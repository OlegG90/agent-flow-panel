import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { renderTree } from "../../flow/render.ts"
import { createPanelServer } from "../../server/panel-server.ts"
import { openInBrowser } from "../../server/open-browser.ts"
import { PiSessionTracker } from "./pi-session-tracker.ts"
import { VERSION } from "../../version.ts"

/** Tools that hand work to a sub-agent; their outcome may only arrive via `tool_execution_end`. */
const DELEGATE_TOOLS = new Set(["oh_my_pi_delegate_task", "oh_my_pi_subagent", "task"])

/** Session files are named `<timestamp>_<session-id>.jsonl`; the host may use either path separator. */
export function sessionIDFromFile(file: string): string {
  const base = file.split(/[\\/]/).pop() ?? file
  return base.replace(/\.jsonl$/i, "").replace(/^[^_]*_/, "")
}

function textOf(content: readonly { type: string }[]): string {
  return content
    .flatMap((block) => ("text" in block && typeof block.text === "string" ? [block.text] : []))
    .join("\n")
}

export default function piExtension(pi: ExtensionAPI): void {
  // Which build Pi actually loaded (dist bundle vs src entry) is the first
  // thing worth knowing when the panel misbehaves — but not on every start.
  if (process.env["FLOW_PANEL_DEBUG"]) {
    console.log(`[flow-panel] v${VERSION} loaded`)
  }
  const tracker = new PiSessionTracker()
  const panelServer = createPanelServer({
    getTree: () => tracker.tree(),
    source: "Pi / omp",
  })
  tracker.onUpdate(() => panelServer.publish())

  let lastActiveSessionID: string | undefined

  async function openPanel(sessionID: string, reset: boolean): Promise<string> {
    if (reset) tracker.reset()
    tracker.setActiveSession(sessionID)
    lastActiveSessionID = sessionID
    try {
      await panelServer.start()
    } catch (err) {
      console.error("[flow-panel] panelServer.start failed:", err)
      throw err
    }
    const url = panelServer.url()
    try {
      await openInBrowser(url)
    } catch (err) {
      console.error("[flow-panel] openInBrowser failed, panel still available at", url, err)
      // Don't throw — return url so caller can still notify user
    }
    return url
  }

  // Event parameters are deliberately left to inference: Pi's own types are what
  // catch a read of a field the event does not have.
  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "fork") return
    const childID = ctx.sessionManager.getSessionId()
    if (!childID) return
    const parentID = event.previousSessionFile
      ? sessionIDFromFile(event.previousSessionFile)
      : lastActiveSessionID
    if (parentID && parentID !== childID) {
      tracker.registerChild(parentID, childID)
    }
  })

  pi.on("before_agent_start", async (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    tracker.setActiveSession(sid)
    lastActiveSessionID = sid
    // Not every run answers a new request: Pi also starts one for an extension's
    // custom message, and omp for a revived sub-agent. Those continue the last unit.
    if (!("prompt" in event) || ("reason" in event && event.reason === "revive")) return
    tracker.dispatchBySession(sid, (store) => store.startUnit(`pi-${Date.now()}`, event.prompt))
  })

  pi.on("turn_start", async (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    tracker.dispatchBySession(sid, (store) => store.startTurn())
  })

  pi.on("message_update", async (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    lastActiveSessionID = sid
    if (event.message.role !== "assistant") return
    // Only real streaming deltas count. `message.content` is not a fallback:
    // under oh-my-pi it contains task JSON ({"i":...}) and creates phantom text.
    const update = event.assistantMessageEvent
    if (update.type === "thinking_delta") {
      tracker.dispatchBySession(sid, (store) => store.appendAssistantText("", update.delta))
    } else if (update.type === "text_delta") {
      tracker.dispatchBySession(sid, (store) => store.appendAssistantText(update.delta))
    }
  })

  pi.on("tool_call", async (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    lastActiveSessionID = sid
    tracker.dispatchBySession(sid, (store) => {
      store.onToolCall(event.toolCallId, event.toolName, event.input as Record<string, unknown>)
    })
  })

  pi.on("tool_result", async (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    lastActiveSessionID = sid
    const content = textOf(event.content) || event.content
    tracker.dispatchBySession(sid, (store) => {
      store.onToolResult(event.toolCallId, event.toolName, content, event.isError)
    })
  })

  // Mirrors tool_result but fires even for forked delegates.
  pi.on("tool_execution_end", async (event, ctx) => {
    if (!DELEGATE_TOOLS.has(event.toolName)) return
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    tracker.dispatchBySession(sid, (store) => {
      store.onToolResult(event.toolCallId, event.toolName, event.result ?? "", event.isError)
    })
  })

  pi.on("tool_execution_start", async (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    lastActiveSessionID = sid
    tracker.dispatchBySession(sid, (store) => store.markToolRunning(event.toolCallId))
  })

  pi.on("turn_end", async (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    lastActiveSessionID = sid
    tracker.dispatchBySession(sid, (store) => store.finishTurn())
  })

  // A run can go on after `agent_end` (retry, compaction, queued or background
  // work); the store reopens the unit when the next turn starts.
  pi.on("agent_end", async (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    lastActiveSessionID = sid
    tracker.dispatchBySession(sid, (store) => store.closeOpenUnit())
  })

  pi.on("agent_settled", async (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId() ?? "default"
    lastActiveSessionID = sid
    tracker.dispatchBySession(sid, (store) => store.closeOpenUnit())
  })

  pi.on("session_shutdown", async () => {
    await panelServer.close()
  })

  function treeText(sessionID: string): string {
    const tree = tracker.tree(sessionID)
    return tree.units.length > 0 ? renderTree(tree) : "No flow data recorded for this session."
  }

  pi.registerCommand("flow", {
    description: "Open the Agent Flow panel (keep history)",
    handler: async (_args: string, ctx) => {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      const url = await openPanel(sid, false)
      ctx.ui.notify(`Agent Flow panel: ${url}`, "info")
    },
  })

  // Alias for typo /flaw → same as /flow
  pi.registerCommand("flaw", {
    description: "Open the Agent Flow panel (keep history) — alias for /flow",
    handler: async (_args: string, ctx) => {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      const url = await openPanel(sid, false)
      ctx.ui.notify(`Agent Flow panel: ${url}`, "info")
    },
  })

  pi.registerCommand("flow-reset", {
    description: "Open the Agent Flow panel from scratch",
    handler: async (_args: string, ctx) => {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      const url = await openPanel(sid, true)
      ctx.ui.notify(`Agent Flow panel (reset): ${url}`, "info")
    },
  })

  pi.registerCommand("flaw-reset", {
    description: "Open the Agent Flow panel from scratch — alias for /flow-reset",
    handler: async (_args: string, ctx) => {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      const url = await openPanel(sid, true)
      ctx.ui.notify(`Agent Flow panel (reset): ${url}`, "info")
    },
  })

  // Without this, `/flow-tree` resolves to the Claude Code command file in
  // .claude/commands/, which tells the agent to call an MCP server Pi does
  // not have — and the agent improvises instead of stopping. Registering the
  // name here shadows the file, the way /flow already does.
  pi.registerCommand("flow-tree", {
    description: "Show the Agent Flow step tree for this session",
    handler: async (_args: string, ctx) => {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      // A command handler returns void, so the tree reaches the transcript as
      // a custom message. It stays out of a turn: this is a display, not a
      // question for the model.
      pi.sendMessage(
        { customType: "flow-tree", content: treeText(sid), display: true },
        { triggerTurn: false },
      )
    },
  })

  pi.registerTool({
    name: "flow_panel",
    label: "Flow Panel",
    description: "Open the Agent Flow panel in the default browser, starting fresh from this moment.",
    parameters: Type.Object({}),
    async execute(_toolCallId: string, _params: unknown, _signal: AbortSignal, _onUpdate: unknown, ctx) {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      const url = await openPanel(sid, true)
      return { content: [{ type: "text", text: `Opened ${url}` }], details: { url } }
    },
  })

  pi.registerTool({
    name: "flow_open",
    label: "Flow Panel (keep)",
    description: "Open the Agent Flow panel in the default browser, keeping the current view.",
    parameters: Type.Object({}),
    async execute(_toolCallId: string, _params: unknown, _signal: AbortSignal, _onUpdate: unknown, ctx) {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      const url = await openPanel(sid, false)
      return { content: [{ type: "text", text: `Opened ${url}` }], details: { url } }
    },
  })

  pi.registerTool({
    name: "flow_tree",
    label: "Flow Tree",
    description: "Show the Agent Flow step tree for this session as text.",
    parameters: Type.Object({}),
    async execute(_toolCallId: string, _params: unknown, _signal: AbortSignal, _onUpdate: unknown, ctx) {
      const sid = ctx.sessionManager.getSessionId() ?? "default"
      return { content: [{ type: "text", text: treeText(sid) }], details: {} }
    },
  })
}
