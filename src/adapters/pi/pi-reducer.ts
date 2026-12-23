import type { FlowTree, PlanItem, StepNode } from "../../flow/types.ts"
import { makeAnswer, makeNode } from "../../flow/nodes.ts"

// oh-my-pi streams the `delegate_task` payload through the assistant text
// channel as JSON like {"i":"explore","path":"…"}. It is bookkeeping, not a
// reply, so it must never surface as Model reply text or as an Answer.
const TASK_PAYLOAD_PREFIX = '{"i":'

/**
 * True while `text` is — or is still only a prefix of — a delegate_task
 * payload. Streaming splits the JSON across deltas, so a partial head such as
 * `{"i` must be recognised too; the verdict flips back to false as soon as the
 * accumulated text diverges from the payload shape.
 */
function isTaskPayload(text: string): boolean {
  const head = text.trimStart()
  if (head.length === 0) {
    return false
  }
  return head.startsWith(TASK_PAYLOAD_PREFIX) || TASK_PAYLOAD_PREFIX.startsWith(head)
}

// Oh-my-pi delegation tools — treated as subtask launches (analog of OpenCode `task`)
// Generic `task` is what the omp harness emits for delegates; map it too.
export const SUBTASK_TOOLS: ReadonlySet<string> = new Set(["oh_my_pi_delegate_task", "oh_my_pi_subagent", "task"])

interface TurnState {
  modelCall: StepNode
  modelReply: StepNode
  text: string
  reasoning: string
}

/** The accumulated assistant text minus any delegate_task payload. */
function visibleText(turn: TurnState): string {
  return isTaskPayload(turn.text) ? "" : turn.text
}

function visibleReasoning(turn: TurnState): string {
  return isTaskPayload(turn.reasoning) ? "" : turn.reasoning
}

interface UnitState {
  id: string
  request: StepNode
  plan: PlanItem[]
  turns: TurnState[]
  /** Set when the unit closes; a resumed run that says nothing keeps the earlier one. */
  answer: StepNode | undefined
  /** Opened by a turn that no request preceded. */
  isPlaceholder?: boolean
}

function isEmptyTurn(turn: TurnState): boolean {
  return (
    turn.modelReply.children.length === 0 &&
    visibleText(turn).trim().length === 0 &&
    visibleReasoning(turn).trim().length === 0
  )
}

/**
 * A finished turn with no text, reasoning or tools is oh-my-pi bookkeeping
 * (worktree setup, queue poll). It is kept, but as a distinct dimmed node that
 * explains itself. Derived on read, so content that arrives late needs no undo.
 */
function turnNode(turn: TurnState, index: number): StepNode {
  if (turn.modelCall.state === "running" || !isEmptyTurn(turn)) {
    return structuredClone(turn.modelCall)
  }
  return {
    ...turn.modelCall,
    type: "orchestration",
    label: `Harness · turn ${index}`,
    content: "harness tick — no model output, no tools (worktree/queue housekeeping)",
    children: [],
  }
}

export class PiFlowStore {
  private readonly sessionID: string
  private readonly units: UnitState[] = []
  private openUnit: UnitState | null = null
  private readonly toolNodes = new Map<string, StepNode>()
  private readonly now: () => number

  /**
   * Pi's events carry no timestamps, so durations are the wall clock observed
   * by the extension. The clock is injectable to keep tests deterministic.
   */
  constructor(sessionID: string, now: () => number = Date.now) {
    this.sessionID = sessionID
    this.now = now
  }

  tree(): FlowTree {
    return {
      sessionID: this.sessionID,
      units: this.units.map((unit) => ({
        id: unit.id,
        request: structuredClone(unit.request),
        // A reopened unit is still being answered, so its earlier answer waits.
        steps: [
          ...unit.turns.map(turnNode),
          ...(unit.answer && unit !== this.openUnit ? [structuredClone(unit.answer)] : []),
        ],
        plan: unit.plan.map((item) => ({ ...item })),
      })),
    }
  }

  /** False while the session has only done work that no message asked for. */
  hasRequest(): boolean {
    return this.units.some((unit) => !unit.isPlaceholder)
  }

  /**
   * The host announces a message after the `turn_start` of the turn that answers
   * it, so a turn that has produced nothing yet moves to the new unit.
   */
  startUnit(id: string, prompt: string): UnitState {
    const answering = this.takeUnusedTurn()
    this.closeOpenUnit()
    const last = this.units.at(-1)
    if (last?.isPlaceholder && last.turns.length === 0) {
      this.units.pop()
    }
    const unit: UnitState = {
      id,
      request: makeNode(`ur-${id}`, "user-request", "User request", "completed", prompt),
      plan: [],
      turns: answering ? [answering] : [],
      answer: undefined,
    }
    this.units.push(unit)
    this.openUnit = unit
    // A tool still running belongs to the previous unit and reports there.
    for (const [callID, node] of this.toolNodes) {
      if (node.state !== "running") this.toolNodes.delete(callID)
    }
    return unit
  }

  private takeUnusedTurn(): TurnState | undefined {
    const turn = this.openUnit?.turns.at(-1)
    return turn?.modelCall.state === "running" && isEmptyTurn(turn) ? this.openUnit?.turns.pop() : undefined
  }

  /**
   * A turn without a message of its own continues the last request: the host
   * resumed after a tool call, a retry, a compaction or background work.
   */
  private ensureOpenUnit(): UnitState {
    if (this.openUnit) return this.openUnit
    const last = this.units.at(-1)
    if (!last) {
      const placeholder = this.startUnit(`unit-${this.sessionID}`, "(unknown request)")
      placeholder.isPlaceholder = true
      return placeholder
    }
    this.openUnit = last
    return last
  }

  /** The turn that text and tools belong to. */
  private currentTurn(): TurnState {
    return this.ensureOpenUnit().turns.at(-1) ?? this.startTurn()
  }

  /**
   * Only `turn_start`/`turn_end` carry a turn index, and it restarts at 0 on every
   * continuation, so turns are numbered here and events belong to the newest one.
   */
  startTurn(): TurnState {
    const unit = this.ensureOpenUnit()
    this.finishTurn()
    const index = unit.turns.length
    const modelCall = makeNode(`mc-${unit.id}-${index}`, "model-call", "Model call", "running")
    const modelReply = makeNode(`mr-${unit.id}-${index}`, "model-reply", "Model reply", "running")
    modelCall.children.push(modelReply)
    modelCall.startedAt = this.now()
    modelReply.startedAt = modelCall.startedAt
    const turn: TurnState = { modelCall, modelReply, text: "", reasoning: "" }
    unit.turns.push(turn)
    return turn
  }

  appendAssistantText(delta: string, reasoningDelta?: string): void {
    if (!this.openUnit) return
    const turn = this.currentTurn()
    // Filter on the accumulated text, not on the individual delta: streaming
    // splits the payload JSON across deltas, so no single delta is decisive.
    if (delta) {
      turn.text += delta
      turn.modelReply.content = visibleText(turn)
    }
    if (reasoningDelta) {
      turn.reasoning += reasoningDelta
      turn.modelReply.reasoning = visibleReasoning(turn)
    }
  }

  finishTurn(): void {
    const turn = this.openUnit?.turns.at(-1)
    if (turn?.modelCall.state !== "running") return
    turn.modelCall.state = "completed"
    turn.modelReply.state = "completed"
    turn.modelCall.endedAt = this.now()
    turn.modelReply.endedAt = turn.modelCall.endedAt
  }

  // Pi: tool_call event — before execution, can mutate input. We create ToolCall node.
  onToolCall(toolCallId: string, toolName: string, input?: Record<string, unknown>): StepNode {
    let node = this.toolNodes.get(toolCallId)
    if (node) return node
    const turn = this.currentTurn()
    const isSubtask = SUBTASK_TOOLS.has(toolName)
    let label = isSubtask ? `Sub-agent: ${toolName}` : `Tool: ${toolName}`
    let content = ""
    if (isSubtask && input) {
      const task = typeof input["task"] === "string" ? (input["task"] as string) : ""
      const agent = typeof input["agent"] === "string" ? (input["agent"] as string) : ""
      const category = typeof input["category"] === "string" ? (input["category"] as string) : ""
      if (agent) label = `Sub-agent: ${agent}`
      else if (category) label = `Sub-agent: ${category}`
      content = task || category || ""
    }
    node = makeNode(`tc-${toolCallId}`, "tool-call", label, "running", content)
    node.startedAt = this.now()
    if (isSubtask) node.subtask = true
    this.toolNodes.set(toolCallId, node)
    turn.modelReply.children.push(node)
    return node
  }

  // Pi: tool_result / tool_execution_end
  onToolResult(toolCallId: string, toolName: string, result: unknown, isError: boolean): void {
    const node = this.toolNodes.get(toolCallId)
    if (!node) {
      // No prior tool_call — create synthetic node (e.g. if we missed turn_start)
      this.onToolCall(toolCallId, toolName)
      return this.onToolResult(toolCallId, toolName, result, isError)
    }
    node.endedAt = this.now()
    if (isError) {
      node.state = "failed"
      node.content = String(result ?? "error")
      return
    }
    node.state = "completed"
    if (!node.subtask) {
      const text = typeof result === "string" ? result : JSON.stringify(result ?? "")
      node.content = text.slice(0, 2000)
      const hasResult = node.children.some((c) => c.type === "tool-result")
      if (!hasResult) {
        node.children.push(
          makeNode(`tr-${node.id}`, "tool-result", `Result: ${toolName}`, "completed", node.content),
        )
      }
    } else {
      if (result !== null && typeof result === "object" && "task" in result && typeof result.task === "string") {
        node.content = result.task
      } else if (
        result !== null &&
        typeof result === "object" &&
        "content" in result &&
        typeof result.content === "string"
      ) {
        node.content = result.content
      } else if (typeof result === "string") {
        node.content = result.slice(0, 500)
      }
    }
  }

  isToolRunning(toolCallId: string): boolean {
    return this.toolNodes.get(toolCallId)?.state === "running"
  }

  // Update running state explicitly (tool_execution_start)
  markToolRunning(toolCallId: string): void {
    const node = this.toolNodes.get(toolCallId)
    if (!node) return
    // A tool that already reported an outcome must not fall back to running.
    if (node.state === "completed" || node.state === "failed") return
    node.state = "running"
  }

  closeOpenUnit(): void {
    const unit = this.openUnit
    if (!unit) return
    this.finishTurn()
    const last = unit.turns.at(-1)
    if (last) {
      unit.answer = makeAnswer(unit.id, visibleText(last)) ?? unit.answer
    }
    this.openUnit = null
  }
}
