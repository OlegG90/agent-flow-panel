# Installation

## OpenCode

**Local (dev, no build):**
```jsonc
// opencode.json
{ "$schema": "https://opencode.ai/config.json", "plugin": ["./src/server.ts"] }
```

**From bundle (prod) or global `~/.config/opencode/opencode.jsonc`:**
```jsonc
{ "plugin": ["file:///C:/absolute/path/dist/opencode/server.js"] }
```

After changes — **restart OpenCode** (config is not hot-reloaded). The plugin provides tools `flow_panel` / `flow_open` / `flow_tree`.

The same entries work on OpenCode 1.x and 2.x: the plugin's default export carries both the V1 `server()` and the V2 `setup()`. Verified on 2.2.3 with the global config pointing at the project folder (`"plugin": ["file:///C:/absolute/path/agent-flow-panel"]`, resolved through `package.json` `exports`).

On 2.x the Plan panel stays empty until you turn on OpenCode's `todowrite` tool, which is off by default:

```json
{
  "experimental": { "todo": true }
}
```

Newer 2.x versions (checked in the 2.6.7 source) also accept the environment variable `OPENCODE_FLAGS=todo`, which overrides the config. Two things to watch for:

- `OPENCODE_FLAGS=all` and `experimental.all_flags` do **not** turn it on; `todo` has to be named.
- A project config with its own `experimental` block replaces the global one, so repeat `"todo": true` there.

## Claude Code

Claude Code has no plugin event API, so the panel is served by an **MCP server**
that reads the session transcript Claude Code already writes to
`~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.

```sh
npm run build   # produces dist/claude/mcp.js
claude mcp add flow-panel -s local -- node C:/path/to/dist/claude/mcp.js
```

Or per project, in `.mcp.json` next to the code you are working on:
```json
{ "mcpServers": { "flow-panel": { "command": "node", "args": ["C:/path/to/dist/claude/mcp.js"] } } }
```

The server provides the same `flow_open` / `flow_panel` / `flow_tree` tools as the
other adapters. This repository ships `/flow` and `/flow-tree` commands under
`.claude/commands/`, which call them.

Pi and oh-my-pi read `.claude/commands/` too, so both names would otherwise
resolve to a file telling the agent to call an MCP server they do not have.
The extension registers `/flow` and `/flow-tree` itself, which shadows the
files — verified through `omp --mode=rpc`, where both report `source:
extension` once it is loaded. Without `-e` the files win, and the commands
say so rather than letting the agent improvise a substitute.

> **Use `-s local`, and here is why it matters.** oh-my-pi reads Claude Code's
> configuration, and this server reads `~/.claude/projects` — so a `flow_open`
> called from omp opens a **Claude Code** panel rather than omp's. Nothing
> breaks; it is simply the wrong agent's flow, silently.
>
> The scope decides who else can see it. Measured by starting omp in the
> project and watching whether it spawns this server:
>
> | Scope | Stored in | Claude Code | omp |
> |---|---|---|---|
> | `user` | `~/.claude.json` → `mcpServers` | sees it | **sees it everywhere** |
> | `project` | `.mcp.json` in the project root | sees it | **sees it in that directory** (`mcp.enableProjectConfig`) |
> | `local` | `~/.claude.json` → `projects[path].mcpServers` | sees it | **does not see it** |
>
> omp walks the top-level `mcpServers` and any `.mcp.json`, but not the nested
> `projects[path]` structure, which is Claude Code's own. For omp's flow, use
> its extension: `omp -e dist/pi/extension.js`.

It deliberately does **not** ship a `.mcp.json`: such a file could only point at
`./dist/claude/mcp.js`, which does not exist until you build, so a fresh clone would get an
entry that prompts for approval and then fails — and registering the server at user
scope as well would put the same name in two scopes, which starts two copies of it.

Two things follow from reading a file rather than a stream:

- **It shows the session you call it from**, even when others run in the same
  directory. To view a finished session, pass its file to the standalone CLI.
- **Updates are per message, not per token.** A transcript line is written when a
  message completes, so steps appear as they finish.
- **Harness events show up as dimmed `Orchestration` nodes** — context
  compaction (with before/after token counts), API errors and their retries,
  model fallbacks. Hook summaries are deliberately not shown: they carry no
  outcome and would add a couple of dozen identical nodes per session.
- **Sub-agents expand under their launch**, read from the transcripts Claude Code
  keeps for them. If such a file was cleaned up, only the brief and report remain.
- **The Plan panel is usually empty.** Newer models get no to-do tools by default
  (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` restores them), and only `TodoWrite` is read.

After `/clear`, call `flow_open` again: the open panel stays on the old session.

## Pi (mariozechner/pi-mono)

**One-off (no install):**
```sh
npm run build
pi -e C:/path/to/dist/pi/extension.js
# single prompt:
pi -e C:/path/to/dist/pi/extension.js -p "hello"
```

**Global:** copy `dist/pi/extension.js` to `~/.pi/agent/extensions/` or add to `~/.pi/agent/settings.json`:
```json
{ "extensions": ["C:/path/to/dist/pi/extension.js"] }
```

## oh-my-pi / omp (can1357/oh-my-pi)

> `omp` uses `~/.omp` (not `~/.pi`) and its own `plugin` manager. The `pi` field in `package.json` is not auto-picked up for `omp` without action.

**A — one-off:**
```sh
npm run build
omp -e C:/path/to/dist/pi/extension.js
```
Inside TUI: `/flow` (keep), `/flow-reset` (from scratch), `/flow-tree` (text tree), or the
tools `flow_panel`/`flow_open`/`flow_tree`.

**B — permanent (recommended): the `extensions` key in `~/.omp/agent/config.yml`.**
```yaml
extensions:
  - C:/path/to/dist/pi/extension.js
```
No admin rights and no symlink, and it applies in every directory. It also loads in *every*
omp session, so a broken build here breaks omp everywhere until the line is removed — keep a
stable copy of the bundle outside the repository if that matters. Append carefully: the file
may have no trailing newline, and `>>` then produces `enabled: trueextensions:`.

`omp plugin link "C:/path/to/project"` also works but needs Developer Mode or admin for the
symlink; on `EPERM`, `xcopy /E /I dist %USERPROFILE%\.omp\plugins\flow-panel\dist`.

Check — the extension announces its version, but only under the debug flag:
```sh
FLOW_PANEL_DEBUG=1 omp -e C:/path/to/dist/pi/extension.js -p "hi"   # → [flow-panel] vX.Y.Z loaded
```
To see where each command comes from, ask omp for its own registry:
```sh
echo '{"type":"noop"}' | omp --mode=rpc --no-session
```
The `available_commands_update` frame lists every command with a `source`. With the extension
loaded, `flow` and `flow-tree` both report `source: extension`; without it they fall back to
`source: file` — the Claude Code command files, which is the wrong answer.

## Build & development

**Node versions.** `package.json` declares `engines: { node: ">=22.18" }`, which is what it
takes to *build*: every `.ts` entry point here — `npm run panel:fixture`, `npm test`,
`npm run flow-panel` — runs with no type-stripping flag, and unflagged type stripping landed
in 22.18. The **built bundles** are plain JavaScript and only need **Node ≥ 17** (for
`structuredClone`), so an agent on an older runtime can still load them. Development happens
on current Node (26 at the time of writing); nothing in the toolchain pins a ceiling.

Running the **tests** asks for more, and `engines` deliberately does not say so: jsdom — which
drives the panel's behaviour tests — declares `^22.22.2 || ^24.15.0 || >=26.0.0`, above the
floor here. So on Node 22.18–22.22.1 the plugin builds and runs while the test suite may not.
That is the intended trade: `engines` describes what it takes to build and run the plugin, not
to test it, and raising it would turn a contributor-only concern into an install-time warning
for everyone.

```sh
npm install
npm run build          # → dist/opencode/server.js + dist/claude/mcp.js + dist/pi/extension.js
npm test               # node --test src/**/*.test.ts (214 tests)
npm run typecheck
npm run lint
npm run panel:fixture  # → docs/previews/panel-preview-*.html
```
