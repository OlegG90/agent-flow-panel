import { describe, it } from "node:test"
import assert from "node:assert/strict"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import piExtension, { sessionIDFromFile } from "./extension.ts"

interface SentMessage {
  customType: string
  content: string
  display: boolean
}

interface Harness {
  fire(name: string, event: unknown): Promise<void>
  run(command: string): Promise<void>
  commands: string[]
  sent: SentMessage[]
}

function harness(): Harness {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>()
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>()
  const sent: SentMessage[] = []

  const ctx = {
    sessionManager: { getSessionId: () => "s1", getBranch: () => [] },
    ui: { notify: () => {}, confirm: async () => true },
    hasUI: true,
    signal: new AbortController().signal,
  } as unknown as ExtensionContext

  const pi = {
    on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, fn),
    registerCommand: (name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
      commands.set(name, spec.handler),
    registerTool: () => {},
    sendMessage: (message: SentMessage) => sent.push(message),
  } as unknown as ExtensionAPI

  piExtension(pi)

  return {
    async fire(name, event) {
      await handlers.get(name)?.(event, ctx)
    },
    async run(command) {
      const handler = commands.get(command)
      assert.ok(handler, `no /${command} command registered`)
      await handler("", ctx)
    },
    get commands() {
      return [...commands.keys()]
    },
    sent,
  }
}

describe("pi extension commands", () => {
  it("registers flow-tree so it shadows the Claude Code command file", () => {
    // Pi resolves a command file in .claude/commands/ when no extension
    // claims the name. That file tells the agent to call an MCP server Pi
    // does not have, and the agent invents a substitute instead of stopping.
    assert.ok(harness().commands.includes("flow-tree"))
  })

  it("puts the tree in the transcript without starting a turn", async () => {
    const pi = harness()
    await pi.fire("turn_start", { turnIndex: 0 })
    await pi.fire("message_start", { message: user("Compare the pricing pages") })
    await pi.fire("message_update", {
      message: { role: "assistant" },
      assistantMessageEvent: { type: "text_delta", delta: "Fetching both pages." },
    })
    await pi.fire("turn_end", { turnIndex: 0 })

    await pi.run("flow-tree")

    assert.equal(pi.sent.length, 1)
    const [message] = pi.sent
    assert.equal(message?.display, true)
    assert.match(message?.content ?? "", /Compare the pricing pages/)
  })

  it("says so plainly when nothing has been recorded", async () => {
    const pi = harness()
    await pi.run("flow-tree")
    assert.match(pi.sent[0]?.content ?? "", /No flow data recorded/)
  })
})

function user(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { role: "user", content: [{ type: "text", text }], timestamp: 0, ...extra }
}

interface TurnOptions {
  toolCallId?: string
  /** Messages delivered to the model in this turn. */
  messages?: Array<Record<string, unknown>>
}

/** One turn exactly as Pi emits it: messages follow `turn_start`, and only `turn_start`/`turn_end` carry `turnIndex`. */
async function turn(
  pi: Harness,
  turnIndex: number,
  text: string,
  { toolCallId, messages = [] }: TurnOptions = {},
): Promise<void> {
  await pi.fire("turn_start", { type: "turn_start", turnIndex, timestamp: 0 })
  for (const message of messages) {
    await pi.fire("message_start", { type: "message_start", message })
  }
  await pi.fire("message_update", {
    type: "message_update",
    message: { role: "assistant", content: [] },
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
  })
  if (toolCallId) {
    const call = { toolCallId, toolName: "bash", input: { command: "ls" } }
    await pi.fire("tool_call", { type: "tool_call", ...call })
    await pi.fire("tool_result", {
      type: "tool_result",
      ...call,
      content: [{ type: "text", text: `output of ${toolCallId}` }],
      isError: false,
    })
  }
  await pi.fire("turn_end", { type: "turn_end", turnIndex, toolResults: [] })
}

async function treeOf(pi: Harness): Promise<string> {
  await pi.run("flow-tree")
  return pi.sent.at(-1)?.content ?? ""
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

describe("pi extension events", () => {
  it("keeps the text and tools of each turn in that turn", async () => {
    const pi = harness()
    await turn(pi, 0, "first", { toolCallId: "c0", messages: [user("Do it")] })
    await turn(pi, 1, "second", { toolCallId: "c1" })
    await turn(pi, 2, "third")
    await pi.fire("agent_end", { messages: [] })
    await pi.fire("agent_settled", { aborted: false })

    const tree = await treeOf(pi)
    assert.equal(count(tree, /Model call/g), 3)
    assert.doesNotMatch(tree, /Harness/)
    assert.match(tree, /first[\s\S]*output of c0[\s\S]*second[\s\S]*output of c1[\s\S]*third/)
    assert.match(tree, /Answer: third/)
  })

  it("continues the same request when the run resumes after agent_end", async () => {
    const pi = harness()
    await turn(pi, 0, "before retry", { messages: [user("Do it")] })
    await pi.fire("agent_end", { messages: [], willContinue: true })
    // The host restarts turnIndex at 0 for the continuation.
    await turn(pi, 0, "after retry")
    await pi.fire("agent_end", { messages: [] })

    const tree = await treeOf(pi)
    assert.equal(count(tree, /Unit of Work/g), 1)
    assert.equal(count(tree, /Model call/g), 2)
    assert.equal(count(tree, /Answer/g), 1)
    assert.match(tree, /Answer: after retry/)
  })

  it("opens a request for a message queued while the agent works", async () => {
    const pi = harness()
    await turn(pi, 0, "looking", { toolCallId: "c0", messages: [user("Do it")] })
    await turn(pi, 1, "both done", { messages: [user("Also this")] })
    await pi.fire("agent_end", { messages: [] })

    const tree = await treeOf(pi)
    assert.equal(count(tree, /Unit of Work/g), 2)
    assert.equal(count(tree, /Model call/g), 2)
    assert.doesNotMatch(tree, /Harness|unknown request/)
    assert.match(tree, /Do it[\s\S]*looking[\s\S]*Also this[\s\S]*both done/)
  })

  it("opens one request when omp announces the message before the turn", async () => {
    const pi = harness()
    await pi.fire("before_agent_start", { reason: "prompt", prompt: "Do it" })
    await pi.fire("message_start", { message: user("Do it", { attribution: "user" }) })
    await turn(pi, 0, "done")
    await pi.fire("agent_end", { messages: [] })

    const tree = await treeOf(pi)
    assert.equal(count(tree, /Unit of Work/g), 1)
    assert.match(tree, /Answer: done/)
  })

  it("shows an omp skill the way it was typed, not its body", async () => {
    const pi = harness()
    const skill = {
      role: "custom",
      customType: "skill-prompt",
      display: true,
      attribution: "user",
      content: "Long skill body",
    }
    const notice = { ...skill, customType: "x-notice", display: false, content: "hidden notice" }
    await turn(pi, 0, "a", { messages: [{ ...skill, details: { name: "review", args: "main" } }, notice] })
    await turn(pi, 0, "b", { messages: [{ ...skill, details: { name: "x", prompt: "please /skill:x now" } }] })

    const tree = await treeOf(pi)
    assert.match(tree, /\/skill:review main[\s\S]*please \/skill:x now/)
    assert.doesNotMatch(tree, /Long skill body|hidden notice/)
  })

  it("takes an agent's message as the request only when it opens the session", async () => {
    const pi = harness()
    await turn(pi, 0, "on it", { messages: [user("Sub-agent task", { attribution: "agent" })] })
    await turn(pi, 1, "done", { messages: [user("Budget is low", { attribution: "agent" })] })
    await pi.fire("agent_end", { messages: [] })

    const tree = await treeOf(pi)
    assert.equal(count(tree, /Unit of Work/g), 1)
    assert.match(tree, /Sub-agent task/)
    assert.doesNotMatch(tree, /unknown request|Budget is low/)
  })

  it("shows the prompt omp opens a new session with", async () => {
    const pi = harness()
    const plan = { role: "developer", content: "Execute the plan", attribution: "agent", synthetic: true }
    await turn(pi, 0, "done", { messages: [plan] })
    await pi.fire("agent_end", { messages: [] })

    const tree = await treeOf(pi)
    assert.match(tree, /User request: Execute the plan/)
    assert.doesNotMatch(tree, /unknown request/)
  })

  it("fails a blocked tool and keeps a later call that reuses its id", async () => {
    const pi = harness()
    await pi.fire("turn_start", { turnIndex: 0 })
    await pi.fire("message_start", { message: user("First") })
    await pi.fire("tool_call", { toolCallId: "wait:0", toolName: "bash", input: {} })
    await pi.fire("tool_execution_end", {
      toolCallId: "wait:0",
      toolName: "bash",
      result: { content: [{ type: "text", text: "blocked by policy" }], details: {} },
      isError: true,
    })
    await pi.fire("turn_end", { turnIndex: 0 })
    await pi.fire("agent_end", { messages: [] })
    await turn(pi, 0, "ok", { toolCallId: "wait:0", messages: [user("Second")] })

    const tree = await treeOf(pi)
    assert.match(tree, /First[\s\S]*\[failed\] Tool: bash.*blocked by policy[\s\S]*Second[\s\S]*output of wait:0/)
  })

  for (const [name, event, message] of [
    ["Pi custom message", { messageType: "custom" }, { role: "custom", customType: "x", content: "wake" }],
    ["omp revive", { reason: "revive", prompt: "" }, undefined],
    [
      "omp auto-continue",
      { reason: "prompt", prompt: "Continue" },
      { role: "developer", content: "Continue", attribution: "agent", synthetic: true },
    ],
  ] as const) {
    it(`does not open a request for a run nobody asked for: ${name}`, async () => {
      const pi = harness()
      await turn(pi, 0, "done", { messages: [user("Do it")] })
      await pi.fire("agent_end", { messages: [] })
      await pi.fire("before_agent_start", event)
      await turn(pi, 0, "woken up", { messages: message ? [message] : [] })
      await pi.fire("agent_end", { messages: [] })

      const tree = await treeOf(pi)
      assert.equal(count(tree, /Unit of Work/g), 1)
      assert.match(tree, /Answer: woken up/)
    })
  }

  it("keeps a running turn when omp reports the replaced loop late", async () => {
    const pi = harness()
    await pi.fire("turn_start", { turnIndex: 0 })
    await pi.fire("message_start", { message: user("Do it") })
    await pi.fire("agent_end", { messages: [], willContinue: true })
    await pi.fire("message_update", {
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "still here" },
    })
    await pi.fire("turn_end", { turnIndex: 0 })
    await pi.fire("agent_end", { messages: [] })

    const tree = await treeOf(pi)
    assert.doesNotMatch(tree, /Harness/)
    assert.match(tree, /Answer: still here/)
  })

  it("keeps the earlier answer when a resumed run says nothing", async () => {
    const pi = harness()
    await turn(pi, 0, "done", { messages: [user("Do it")] })
    await pi.fire("agent_end", { messages: [] })
    await pi.fire("turn_start", { turnIndex: 0 })
    await pi.fire("turn_end", { turnIndex: 0 })
    await pi.fire("agent_end", { messages: [] })

    assert.match(await treeOf(pi), /Answer: done/)
  })

  it("reads the session id out of a session file path", () => {
    const file = "2026-12-22T10-00-00-000Z_0199-abc.jsonl"
    assert.equal(sessionIDFromFile(`/home/u/.pi/agent/sessions/p/${file}`), "0199-abc")
    assert.equal(sessionIDFromFile(`C:\\Users\\u\\.pi\\agent\\sessions\\p\\${file}`), "0199-abc")
  })
})
