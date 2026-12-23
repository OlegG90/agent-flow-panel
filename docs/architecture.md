# Architecture

## Shared core (60% portable)

- `src/flow/types.ts` — domain (`StepType`, `StepState`, `FlowTree`, `UnitOfWork`, `PlanItem`, `TokenUsage`). `StepNode` carries optional `startedAt`/`endedAt`/`tokens`/`cost`. Unchanged across platforms.
- `src/flow/nodes.ts` — step construction shared by every adapter (`makeNode`, `makeAnswer`) and the node-id prefix contract the panel keys collapse/selection/`/node` off.
- `src/flow/panel-routes.ts` — the paths the server, renderer and client agree on.
- `src/flow/panel-styles.ts` / `src/flow/panel-client.ts` — the panel's stylesheet and its browser half, split out of render.ts so editing the toolbar no longer means editing a string buried in the tree renderer. `panel-client.test.ts` drives the real export page in jsdom, which is what catches cascade and filter regressions.
- `src/server/open-browser.ts` — one `openInBrowser`, shared by all three entry points.
- `src/flow/render.ts` — rendering `renderTree` (text) + `renderPanelHtml`/`renderFlowHtml`/`renderExportHtml` (HTML). Recursive `walk`, `collapseTurn` (ModelCall+ModelReply → one row), `metrics`/`unitSummary` (duration, tokens, cost badges), `truncate` 80/120, `escapeHtml`/`attrEscape`, and page assembly. It pulls `STYLES` and `clientScript(live)` from the panel modules above rather than owning them. `renderExportHtml` renders the same page with content inlined and no stream. Single-line `renderFlowHtml` for SSE.
- `src/flow/tracker.ts` — `BaseSessionTracker<S>`: `stores:Map<sessionID,S>` + `childrenOf:Map<parentID,{id,created}[]>`, `registerChild` (idempotent), `tree`/`compose`/`graft`/`summaryNode` (`MAX_DETAILED_SUBTASKS=3`). `compose` grafts a launch node by its `childSessionID` when the adapter set one (OpenCode 2.x, Claude Code), and matches the remaining launch nodes positionally against the children no node claimed (sorted by `created`, tie-break on `id`) — the only path for adapters without ids (OpenCode 1.x, Pi). A graft never recurses into a session already on the chain. Every adapter extends it; only `dispatch` is platform-specific. An adapter can clear `foldsExtraLaunches` to keep launches past the third as single nodes.
- `src/server/panel-server.ts` — `http` + SSE: `GET /` → `renderPanelHtml(getTree())`, `/data` → `JSON`, `/events` → `text/event-stream` (`: connected` + `data: <html>`), `publish()` coalesces frames on a leading+trailing window (`coalesceMs`, default 120ms) and broadcasts to `Set<ServerResponse>`, random port `0`. Routes: `/`, `/data`, `/node?id=`, `/export`, `/events`. Every one is gated by a per-run 128-bit token (`?t=…`, `timingSafeEqual`); `url(path?)` builds tokenized URLs.

## Adapters — thin isolation

```
src/
  flow/            # shared: types, nodes, render, panel-{routes,styles,client}, tracker
  server/          # panel-server, open-browser
  adapters/
    opencode/      # FlowStore, SessionTracker (V1 Event); V2FlowStore, V2SessionTracker (V2 Event)
    claude/        # transcript reducer, session-source, mcp-server
    pi/            # PiFlowStore, PiSessionTracker, extension.ts
  server.ts        # OpenCode entry (plugin module)
  mcp.ts           # Claude Code entry (stdio MCP server)
  extension.ts     # re-export pi (Pi/omp entry)
```

The dependency arrow points one way: `flow/` never imports an adapter. Adapter tests live next to their adapter (`adapters/opencode|claude|pi/*.test.ts`).

### OpenCode (`adapters/opencode/`)

`FlowStore` on `Event{ message.updated, message.part.updated{delta}, todo.updated, session.idle, session.created{parentID} }`:
- `Unit` opens on the first `text` with `role=user` (ignores synthetic), closes on `session.idle` or the next `UserRequest`.
- `TurnState{modelCall→modelReply}` on `step-start`/`step-finish`, `reasoning`/`text` via `delta`.
- `tool` part `pending→running→completed/failed`, `tool==="task"` + `subtask` part merge into a single `subtask:true` node (queues `turnUnmatched`/`turnTaskCalls` for ordering). `ToolState.time` → `startedAt`/`endedAt`; `ToolState.title` is promoted into the label (`Tool: bash · npm test`) unless it repeats the tool name.
- `AssistantMessage.time`/`tokens` → metrics on the turn's `model-call`. `cost` is read into the node when the provider supplies a non-zero one; it is not something the panel promises, since subscription plans and gateways report none.
- `Plan` from `todo.updated` (buffer `pendingTodos`).

`SessionTracker extends BaseSessionTracker<FlowStore>` — adds only `dispatch(event)`: `session.created{parentID}` → `registerChild`, everything else routed by `sessionIDOf`. Composition (positional: sort by `created`, tie-break on `id`; recursive flat graft of `request+steps`, `subtask-summary` beyond the third) lives in the shared base.

### OpenCode 2.x (`adapters/opencode/v2-*`)

OpenCode 2.x no longer emits V1 events; `setup()` subscribes to the V2 public stream (`{type, created, data}`, field names from `@opencode/schema/session-event`). `V2FlowStore` builds the same `FlowTree`:
- `Unit` opens when a `user` inbox item is **delivered** (`session.inbox.enqueued` carries the text, `session.inbox.cancelled` drops it) and closes on `session.execution.succeeded|failed|interrupted`; failed/interrupted mark every still-running step `failed`. A delivered `synthetic` item (a background sub-agent's completion notice) reopens the last unit instead of starting a new one.
- `TurnState` per `assistantMessageID` on `session.step.started` → `step.ended|failed` (tokens, cost, error). `text`/`reasoning` blocks stream via `*.delta` and are replaced by `*.ended`; both kinds share one `ordinal` sequence.
- `session.tool.input.started{name}` → `called{input}` → `success{content}|failed{error}`. `subagent` becomes a `subtask:true` launch node labelled from `input.agent`/`description`; `tool.progress`/`success` `metadata.sessionID` sets its `childSessionID`, so the child is grafted by id even when `session.created` arrives out of order or not at all. A follow-up (`input.sessionID`) is a plain node: its child is already grafted under the original launch. A background run (`success.metadata.status === "running"`) stays running until the child session's own `execution.*`, which `V2SessionTracker` forwards to the parent store (`childFinished`).
- `Plan` from `todowrite` input (only registered when OpenCode's `todo` flag is on: `experimental.todo` or, in newer versions, `OPENCODE_FLAGS=todo`).

### Claude Code (`adapters/claude/`)

Claude Code exposes no plugin event API, so this adapter is **pull, not push**: it reduces the JSONL transcript Claude Code writes to `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.

- `transcript.ts` — `reduceTranscript(lines)` → `FlowTree`. A human prompt is a `user` record with `origin.kind: "human"`, or a `queued_command` attachment of that origin when it was sent while the agent worked. Older records have no `origin`, so harness texts are recognised by their opening tag. Everything else that arrives as a `user` record — task notifications, peer messages, compaction summaries, `isMeta` — continues the open unit, and opens one only when there is none; one `requestId` is one `ModelCall`; `text`/`thinking` blocks split into content/reasoning; `tool_use` ↔ `tool_result` link by `tool_use_id` with `is_error`; `TodoWrite.input.todos` becomes the `Plan`; `message.usage` becomes tokens (no cost — Claude Code does not report one).
- **Timing quirk:** a transcript timestamp is when the line was *written*, and most calls occupy one line, so `startedAt` comes from the preceding record — that gap is the real latency.
- **Labels:** no `ToolState.title` exists, so it is synthesized from the tool's input (`command`, `file_path`, `pattern`, …).
- `session-source.ts` — `encodeProjectDir` (every char outside `[a-zA-Z0-9-]` → `-`, verified against every project directory on disk), session discovery, and a recursive `fs.watch`. The session is the one whose transcript holds the tool call being served (`_meta["claudecode/toolUseId"]`), else `CLAUDE_CODE_SESSION_ID`, else the newest transcript. The variable alone is not enough: `/clear` starts a new session but keeps the MCP server process, so its copy goes stale (observed on 2.1.354). Re-reduces the whole file (~17ms on 2.8MB) rather than tailing.
- `mcp-server.ts` — `McpServer` over stdio registering `flow_open`/`flow_panel`/`flow_tree`.

**Orchestration nodes are selective.** Pi's rule — an empty turn — never fires here: of 458 turns in the transcript this was built against, zero produced no text, reasoning or tools. Claude Code records its harness work as `system` records instead, and only four subtypes carry signal:

| Subtype | Node | Fields used |
|---|---|---|
| `compact_boundary` | `Context compacted (auto / manual)` | `compactMetadata.preTokens` → `postTokens`, `durationMs` becomes the node's duration |
| `api_error` | `API error <status>`, state `failed` | `error.status`, or `error.formatted`/`message` for transport failures that carry no status, plus `retryAttempt`/`maxRetries` |
| `model_refusal_fallback` | `Model fallback: <from> → <to>`, state `failed` | `originalModel`, `fallbackModel`, `apiRefusalCategory` |
| `local_command` | `Local command` | `content`, with the `<local-command-*>` wrapper stripped |

Everything else is dropped on purpose. `stop_hook_summary` is the notable exclusion: a one-time survey of every transcript on the development machine found ~1900 of them and **not one** with a `hookError`, a `stopReason`, or `preventedContinuation` set — about 24 identical dimmed nodes per session, which is exactly the clutter the node type exists to prevent. `attachment` (except queued messages), `last-prompt`, `ai-title`, `custom-title`, `mode`, `queue-operation`, `pr-link`, `atis-latch` and `bridge-session` are UI and persistence bookkeeping rather than agent work. A `system` record that arrives before the first prompt has no unit to attach to and is dropped.

That same survey produced 106 orchestration nodes covering all four subtypes, and 54 sub-agent summaries. The counts are a snapshot of one machine, not a property of the plugin — what they establish is that the four chosen subtypes occur and the excluded one never carries signal.

**Sub-agents have transcripts of their own**, at `<session-id>/subagents/agent-<agentId>.jsonl`. The launch result names the `agentId`, which becomes the node's `childSessionID`, and `BaseSessionTracker` grafts the first three runs of a unit. Further launches are not folded into a summary, because each node carries that agent's report. A foreground run expands once it ends: only its result names the `agentId`. A background launch (`status: "async_launched"`) stays `running` until its `<task-notification>` arrives, as a message or as a `queued_command` attachment. A foreground result also carries a run summary (`agentType`, `resolvedModel`, `totalDurationMs`, `usage`, `totalToolUseCount`), kept as a `subtask-summary` node, not an `orchestration` one: Orchestration means work the *harness* did. The tool is named `Agent` in Claude Code 2.x; `Task` is still matched for older transcripts.

### Pi / omp (`adapters/pi/`)

`PiFlowStore`:
- `message_start{role:"user"}` → `UserRequest` + `Unit`, `turn_start` → `ModelCall/Reply{running}`, `message_update{assistantMessageEvent{type,delta}}` → `appendAssistantText` (filters the `{"i":` delegate payload on the **accumulated** text, so a payload split across deltas is caught too; splits `text_delta`/`thinking_delta`), `tool_call{input}` → `ToolCall` (for `oh_my_pi_delegate_task`/`oh_my_pi_subagent` label from `agent`/`category`), `tool_result`/`tool_execution_end` → `completed|failed` (a blocked tool gets only the latter), `markToolRunning`, `turn_end`/`agent_end|settled` → `completed` + `Answer`.

A finished turn without content/tools is shown as `orchestration` (dashed, kept by design instead of hidden). `tree()` derives this on read, so content that arrives late still counts.

Only `turn_start`/`turn_end` carry a `turnIndex`, and it restarts at 0 on every continuation, so the store numbers turns itself and assigns text and tools to the newest one. A turn that arrives with no open unit continues the last one: the host resumed after a retry, a compaction, or queued or background work. With nothing to continue, it goes under an `(unknown request)` placeholder.

Requests are read from `message_start`, not `before_agent_start`: Pi skips the latter for a message queued mid-run, and omp also fires it for prompts of its own. Pi announces the message *after* the `turn_start` of the turn that answers it, so `startUnit` takes over a turn that has produced nothing yet. omp marks messages an agent wrote with `attribution:"agent"`; those continue the open unit, unless they open the session (a sub-agent's task, or an approved plan that omp runs in a new session). An omp skill arrives as a `skill-prompt` custom message and is shown as typed, without the skill's body.

Most Pi events carry no timestamp, so `PiFlowStore(sessionID, now = Date.now)` takes an injectable clock and stamps the wall clock it observes; tokens/cost are unavailable on this platform.

**What omp actually provides, measured.** Running `omp -e dist/pi/extension.js` (omp 18.0.8) confirms the extension loads — it announces itself under `FLOW_PANEL_DEBUG`. Driving the built bundle through the documented event sequence then shows what the adapter can and cannot render: **duration only**, no token counts and no cost, because Pi's events carry neither. `oh_my_pi_delegate_task` is recognised as a sub-agent launch, and a turn with no text, reasoning or tools becomes `Orchestration`.

Note the observation gap: omp's `-p` mode exits as soon as the answer lands, taking the panel with it, and a slash command passed to `-p` reaches the model as ordinary text rather than being dispatched — `omp -p "/flow"` handed `/flow` to the model, which went looking for a `git flow` binary. A **live** omp panel therefore has to be opened from inside the interactive TUI.

omp itself, though, is scriptable through `--mode=rpc`: newline-delimited JSON on stdin, where `type` names the rpc command and the text goes in `message` (`text`/`prompt`/`input` all fail with `e.trimStart`). It answers with an `available_commands_update` frame carrying the whole command registry and, for each entry, a `source` of `builtin` / `skill` / `extension` / `custom` / `file` — which is how the `.claude/commands/` shadowing was established rather than guessed. `prompt_result{agentInvoked}` says whether the model was involved at all, and `--config <overlay.yml>` tries a configuration without touching the real one.

`PiSessionTracker extends BaseSessionTracker<PiFlowStore>` — adds `dispatchBySession` and defaults the fork ordering key to `Date.now()` (Pi's `session_start{reason:"fork", previousSessionFile}` carries no timestamp; parent id = the `<id>` in `<timestamp>_<id>.jsonl`, fallback `lastActiveSessionID`).

## Build & entry points

- `package.json:exports` → `.` and `./server` = `src/server.ts`, `./extension` = `src/extension.ts`, `./mcp` = `src/mcp.ts`. The `.` entry is what lets a config name the package itself rather than a path inside it; a bare `"."` in `opencode.json` would not resolve without it.
- `pi.extensions` + `omp.extensions` → `["./src/extension.ts"]` (the host strips types; the prod bundle is pointed at by absolute path in the host's own config)
- `npm run build` → one bundle per agent, each in its own folder: `dist/opencode/server.js`, `dist/pi/extension.js` (`--external:@earendil-works/* --external:@oh-my-pi/* --external:typebox`), `dist/claude/mcp.js` (MCP SDK inlined).
- `typebox` is a **peer** dependency, supplied by the Pi host (Pi 1.4 ships `typebox@1.3+`), which is why the Pi bundle externalizes it instead of inlining its own copy. The dev dependency tracks the same real package, so what typechecks here is what runs there — an earlier alias to `@sinclair/typebox` made those two different packages under one specifier.
- The folder is deliberate. Every one of these paths ends up quoted in someone's config, and a line reading `node ./dist/claude/mcp.js` says which agent's flow it will show — which matters because an MCP server registered for one agent is visible to the others.
- `src/server.ts` — `tracker`+`panelServer` created **per plugin instance** (not per module), `flow_panel` (reset), `flow_open` (keep), `flow_tree` (text). The default export serves both plugin APIs: 1.x calls `server:Plugin{ event→tracker.dispatch }` (`server.instance.disposed` → `panelServer.close()`); 2.x reads `id` + `setup(ctx)`, which registers the three tools through `ctx.tool.transform` (`codemode:false`, so they are direct tools), feeds `ctx.event.subscribe` into `V2SessionTracker`, and returns a cleanup that aborts the stream and closes the panel server.

See `docs/adr/0001-external-renderer-for-panel.md` (why browser, not TUI), `0002-pi-and-oh-my-pi-adaptation.md` (dual-platform).
