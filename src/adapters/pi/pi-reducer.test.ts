import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { PiFlowStore } from "./pi-reducer.ts"

const SID = "s1"

function store(): PiFlowStore {
  return new PiFlowStore(SID)
}

describe("PiFlowStore", () => {
  it("builds a simple unit with model call and answer", () => {
    const s = store()
    s.startUnit("u1", "Hello agent")
    s.startTurn()
    s.appendAssistantText("Hi there!")
    s.finishTurn()
    s.closeOpenUnit()

    const tree = s.tree()
    assert.equal(tree.units.length, 1)
    const unit = tree.units[0]!
    assert.equal(unit.request.content, "Hello agent")
    assert.equal(unit.steps.length, 2)
    const modelCall = unit.steps[0]!
    assert.equal(modelCall.type, "model-call")
    assert.equal(modelCall.state, "completed")
    const reply = modelCall.children[0]!
    assert.equal(reply.content, "Hi there!")
    const ans = unit.steps[1]!
    assert.equal(ans.type, "answer")
    assert.equal(ans.content, "Hi there!")
  })

  it("tracks a regular tool call and its result", () => {
    const s = store()
    s.startUnit("u1", "run a tool")
    s.startTurn()
    s.onToolCall("c1", "bash")
    s.onToolResult("c1", "bash", "hello from bash", false)
    s.closeOpenUnit()

    const unit = s.tree().units[0]!
    const reply = unit.steps[0]!.children[0]!
    const toolCall = reply.children[0]!
    assert.equal(toolCall.label, "Tool: bash")
    assert.equal(toolCall.state, "completed")
    assert.equal(toolCall.children[0]!.type, "tool-result")
    assert.equal(toolCall.children[0]!.content, "hello from bash")
  })

  it("marks a failed tool call", () => {
    const s = store()
    s.startUnit("u1", "x")
    s.startTurn()
    s.onToolCall("c1", "bash")
    s.onToolResult("c1", "bash", "boom", true)
    const unit = s.tree().units[0]!
    const toolCall = unit.steps[0]!.children[0]!.children[0]!
    assert.equal(toolCall.state, "failed")
    assert.equal(toolCall.content, "boom")
  })

  it("treats oh_my_pi_delegate_task as subtask", () => {
    const s = store()
    s.startUnit("u1", "delegate")
    s.startTurn()
    const node = s.onToolCall("c1", "oh_my_pi_delegate_task", { task: "do research", category: "deep" })
    assert.equal(node.subtask, true)
    assert.equal(node.label, "Sub-agent: deep")
    assert.equal(node.content, "do research")
    s.onToolResult("c1", "oh_my_pi_delegate_task", { task: "done task" }, false)
    assert.equal(node.state, "completed")
    assert.equal(node.content, "done task")
  })

  it("treats oh_my_pi_subagent as subtask with agent name", () => {
    const s = store()
    s.startUnit("u1", "delegate")
    s.startTurn()
    const node = s.onToolCall("c1", "oh_my_pi_subagent", { agent: "explore", task: "find files" })
    assert.equal(node.label, "Sub-agent: explore")
    assert.equal(node.subtask, true)
    assert.equal(node.content, "find files")
  })

  it("appends reasoning via thinking_delta", () => {
    const s = store()
    s.startUnit("u1", "hi")
    s.startTurn()
    s.appendAssistantText("", "Let me think")
    s.appendAssistantText("Hello", undefined)
    const unit = s.tree().units[0]!
    const reply = unit.steps[0]!.children[0]!
    assert.equal(reply.reasoning, "Let me think")
    assert.equal(reply.content, "Hello")
  })

  it("creates synthetic node if tool_result arrives without tool_call", () => {
    const s = store()
    s.startUnit("u1", "x")
    s.onToolResult("c1", "bash", "out", false)
    const tree = s.tree()
    // synthetic tool_result with fallback turnId creates its own unit/turn
    assert.ok(tree.units.length >= 1)
    const allTools = tree.units.flatMap((u) => u.steps.flatMap((m) => m.children[0]?.children ?? []))
    assert.ok(allTools.some((t) => t.label === "Tool: bash" && t.state === "completed"))
  })

  it("handles multiple turns in one unit", () => {
    const s = store()
    s.startUnit("u1", "do stuff")
    s.startTurn()
    s.onToolCall("c1", "bash")
    s.onToolResult("c1", "bash", "out", false)
    s.finishTurn()
    s.startTurn()
    s.appendAssistantText("all done")
    s.finishTurn()
    s.closeOpenUnit()
    const unit = s.tree().units[0]!
    assert.equal(unit.steps.length, 3)
    assert.equal(unit.steps[2]!.type, "answer")
    assert.equal(unit.steps[2]!.content, "all done")
  })

  it("converts empty turn into orchestration node instead of hiding", () => {
    const s = store()
    s.startUnit("u1", "delegate a lot")
    s.startTurn()
    s.onToolCall("c0", "oh_my_pi_delegate_task", { task: "t0", category: "deep" })
    s.finishTurn()
    s.startTurn()
    s.finishTurn()
    s.startTurn()
    s.finishTurn()
    const unit = s.tree().units[0]!
    assert.equal(unit.steps.length, 3)
    assert.equal(unit.steps[1]!.type, "orchestration")
    assert.equal(unit.steps[1]!.label, "Harness · turn 1")
    assert.equal(unit.steps[1]!.content, "harness tick — no model output, no tools (worktree/queue housekeeping)")
    assert.equal(unit.steps[1]!.children.length, 0)
    assert.equal(unit.steps[2]!.type, "orchestration")
    assert.equal(unit.steps[2]!.label, "Harness · turn 2")
  })

  it("ignores delegate_task JSON payload as model text", () => {
    const s = store()
    s.startUnit("u1", "x")
    s.startTurn()
    s.appendAssistantText('{"i":"explore","path":"/a"}')
    s.finishTurn()
    const unit = s.tree().units[0]!
    // should be converted to orchestration because payload is filtered
    assert.equal(unit.steps[0]!.type, "orchestration")
    assert.equal(unit.steps[0]!.label, "Harness · turn 0")
  })
  it("times turns and tools against the injected clock", () => {
    let clock = 1000
    const s = new PiFlowStore(SID, () => clock)
    s.startUnit("u1", "x")
    s.startTurn()
    clock = 1500
    s.onToolCall("c1", "bash")
    clock = 3600
    s.onToolResult("c1", "bash", "ok", false)
    clock = 4000
    s.finishTurn()

    const modelCall = s.tree().units[0]!.steps[0]!
    assert.equal(modelCall.startedAt, 1000)
    assert.equal(modelCall.endedAt, 4000)
    const toolCall = modelCall.children[0]!.children[0]!
    assert.equal(toolCall.startedAt, 1500)
    assert.equal(toolCall.endedAt, 3600)
  })

  it("ignores a delegate_task payload split across streaming deltas", () => {
    const s = store()
    s.startUnit("u1", "x")
    s.startTurn()
    for (const chunk of ['{"i"', ':"explore"', ',"path":"/a"}']) {
      s.appendAssistantText(chunk)
    }
    s.finishTurn()
    const unit = s.tree().units[0]!
    assert.equal(unit.steps[0]!.type, "orchestration")
    s.closeOpenUnit()
    assert.ok(!s.tree().units[0]!.steps.some((step) => step.type === "answer"))
  })

  it("keeps real text that merely starts with a brace", () => {
    const s = store()
    s.startUnit("u1", "x")
    s.startTurn()
    for (const chunk of ["{", ' "hello": true } is valid JSON']) {
      s.appendAssistantText(chunk)
    }
    s.finishTurn()
    const unit = s.tree().units[0]!
    assert.equal(unit.steps[0]!.type, "model-call")
    assert.match(unit.steps[0]!.children[0]!.content, /is valid JSON/)
  })

  it("reports a tool that outlives its request in the unit that started it", () => {
    const s = store()
    s.startUnit("u1", "x")
    s.startTurn()
    s.onToolCall("c1", "bash")
    s.startUnit("u2", "y")
    s.onToolResult("c1", "bash", "late", false)
    const [first, second] = s.tree().units
    assert.equal(first!.steps[0]!.children[0]!.children[0]!.state, "completed")
    assert.equal(second!.steps.length, 0)
  })

  it("gives turns of different units distinct node ids", () => {
    const s = store()
    for (const id of ["u1", "u2"]) {
      s.startUnit(id, "x")
      s.startTurn()
      s.appendAssistantText("hi")
      s.closeOpenUnit()
    }
    const ids = s.tree().units.map((unit) => unit.steps[0]!.id)
    assert.equal(new Set(ids).size, 2)
  })

  it("restores a turn closed as empty when its text arrives late", () => {
    const s = store()
    s.startUnit("u1", "x")
    s.startTurn()
    s.finishTurn()
    s.appendAssistantText("late")
    const call = s.tree().units[0]!.steps[0]!
    assert.equal(call.type, "model-call")
    assert.equal(call.children[0]!.content, "late")
  })
})
