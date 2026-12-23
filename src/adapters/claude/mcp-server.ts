import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { renderTree } from "../../flow/render.ts"
import { createPanelServer } from "../../server/panel-server.ts"
import { openInBrowser } from "../../server/open-browser.ts"
import { VERSION } from "../../version.ts"
import { createTranscriptSource, type DiscoveryOptions } from "./session-source.ts"

function textResult(text: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text }] }
}

interface ToolCall {
  _meta?: Record<string, unknown>
}

/** Claude Code names the tool call it is making; other MCP clients do not. */
function toolUseIDOf(call: ToolCall): string | undefined {
  const id = call._meta?.["claudecode/toolUseId"]
  return typeof id === "string" ? id : undefined
}

/**
 * Claude Code has no plugin event API, so the panel is driven from the
 * session transcript and exposed as an MCP server: the three tools match the
 * OpenCode and Pi adapters, so the flow_* vocabulary is the same everywhere.
 *
 * This server only ever shows a **Claude Code** session — it reads
 * ~/.claude/projects. Registering it at user scope makes it visible to every
 * MCP client on the machine, and oh-my-pi reads Claude Code's user config, so
 * calling these tools from omp opens a Claude Code panel rather than omp's
 * own. The tool descriptions say so, because the agent picking a tool is the
 * last place that mistake can still be caught.
 */
export function createFlowMcpServer(options: DiscoveryOptions = {}): {
  server: McpServer
  close: () => Promise<void>
} {
  const source = createTranscriptSource(options)
  const panel = createPanelServer({ getTree: () => source.tree(), source: "Claude Code" })
  source.onChange(() => panel.publish())

  const server = new McpServer({ name: "flow-panel", version: VERSION })

  // A transcript is always read whole, so there is no view to keep or reset:
  // both open tools do the same, and exist for parity with the other adapters.
  const open = async (call: ToolCall): Promise<ReturnType<typeof textResult>> => {
    await source.refresh(toolUseIDOf(call))
    await panel.start()
    const url = panel.url()
    try {
      await openInBrowser(url)
    } catch {
      // A headless box still gets a working URL back.
    }
    return textResult(`Opened ${url}`)
  }

  server.registerTool(
    "flow_open",
    {
      title: "Flow Panel (Claude Code)",
      description:
        "Open the Agent Flow panel for the current Claude Code session. Shows Claude Code only — other agents have their own panel.",
    },
    open,
  )

  server.registerTool(
    "flow_panel",
    {
      title: "Flow Panel (Claude Code)",
      description:
        "Same as flow_open: open the Agent Flow panel for the current Claude Code session. Shows Claude Code only — other agents have their own panel.",
    },
    open,
  )

  server.registerTool(
    "flow_tree",
    {
      title: "Flow Tree (Claude Code)",
      description: "Show the Agent Flow step tree for the current Claude Code session as text.",
    },
    async (call) => {
      await source.refresh(toolUseIDOf(call))
      const tree = source.tree()
      return textResult(
        tree.units.length > 0 ? renderTree(tree) : "No flow data recorded for this session.",
      )
    },
  )

  return {
    server,
    close: async (): Promise<void> => {
      source.close()
      await panel.close()
    },
  }
}

export async function runStdioServer(
  options: DiscoveryOptions = { sessionID: process.env["CLAUDE_CODE_SESSION_ID"] || undefined },
): Promise<void> {
  const { server, close } = createFlowMcpServer(options)
  const shutdown = (): void => {
    void close().finally(() => process.exit(0))
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
  await server.connect(new StdioServerTransport())
}
