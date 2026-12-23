import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createTranscriptSource,
  encodeProjectDir,
  findActiveTranscript,
  findTranscriptByToolUse,
  listTranscripts,
  readTree,
} from "./session-source.ts"

const CWD = "C:\\Workspace\\Sandbox\\Projects\\Opencode_Plg"

function sandbox(): { home: string; dir: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "flow-claude-"))
  const dir = join(home, ".claude", "projects", encodeProjectDir(CWD))
  mkdirSync(dir, { recursive: true })
  return { home, dir, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

function writeTranscript(dir: string, id: string, prompt: string, mtimeSeconds: number): void {
  const path = join(dir, `${id}.jsonl`)
  writeFileSync(
    path,
    [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: prompt },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        requestId: "r1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      }),
    ].join("\n"),
  )
  utimesSync(path, mtimeSeconds, mtimeSeconds)
}

describe("encodeProjectDir", () => {
  it("replaces every character outside [a-zA-Z0-9-] with a dash", () => {
    // Verified against every project directory in a real ~/.claude/projects.
    assert.equal(encodeProjectDir(CWD), "C--Workspace-Sandbox-Projects-Opencode-Plg")
    assert.equal(encodeProjectDir("C:\\Users\\OlegG"), "C--Users-OlegG")
    assert.equal(encodeProjectDir("/home/me/proj_x"), "-home-me-proj-x")
  })
})

describe("transcript discovery", () => {
  it("lists this directory's transcripts newest first", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "old", "first", 1_000)
    writeTranscript(box.dir, "new", "second", 2_000)

    const refs = listTranscripts({ cwd: CWD, home: box.home })
    assert.deepEqual(
      refs.map((r) => r.sessionID),
      ["new", "old"],
    )
  })

  it("picks the most recently written transcript as the active one", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "old", "first", 1_000)
    writeTranscript(box.dir, "new", "second", 2_000)

    assert.equal(findActiveTranscript({ cwd: CWD, home: box.home })?.sessionID, "new")
  })

  it("ignores non-transcript files", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "s1", "hello", 1_000)
    writeFileSync(join(box.dir, "notes.md"), "not a transcript")
    mkdirSync(join(box.dir, "memory"), { recursive: true })

    assert.equal(listTranscripts({ cwd: CWD, home: box.home }).length, 1)
  })

  it("returns nothing when the project has no transcript directory", () => {
    const refs = listTranscripts({ cwd: "C:\\nope\\missing", home: join(tmpdir(), "flow-absent") })
    assert.deepEqual(refs, [])
  })
})

describe("createTranscriptSource", () => {
  it("reduces the active transcript into a tree", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "s1", "list the files", 1_000)

    const source = createTranscriptSource({ cwd: CWD, home: box.home })
    t.after(() => source.close())
    const tree = source.tree()
    assert.equal(tree.sessionID, "s1")
    assert.equal(tree.units[0]?.request.content, "list the files")
  })

  it("serves an empty flow when there is no transcript at all", (t) => {
    const box = sandbox()
    t.after(box.cleanup)

    const source = createTranscriptSource({ cwd: CWD, home: box.home })
    t.after(() => source.close())
    assert.deepEqual(source.tree(), { sessionID: "", units: [] })
  })

  it("re-reads after the transcript changes", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "s1", "first prompt", 1_000)

    const source = createTranscriptSource({ cwd: CWD, home: box.home })
    t.after(() => source.close())
    assert.equal(source.tree().units[0]?.request.content, "first prompt")
    assert.deepEqual(source.tree(), source.tree())

    writeTranscript(box.dir, "s1", "second prompt", 3_000)
    assert.equal(source.tree().units[0]?.request.content, "second prompt")
  })

  it("follows a newer session started in the same directory", async (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "s1", "old session", 1_000)

    const source = createTranscriptSource({ cwd: CWD, home: box.home })
    t.after(() => source.close())
    assert.equal(source.tree().sessionID, "s1")

    writeTranscript(box.dir, "s2", "new session", 5_000)
    await source.refresh()
    assert.equal(source.tree().sessionID, "s2")
    assert.equal(source.tree().units[0]?.request.content, "new session")
  })

  it("stays on its own session when another one is newer", async (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "mine", "my work", 1_000)
    writeTranscript(box.dir, "other", "parallel work", 5_000)

    const source = createTranscriptSource({ cwd: CWD, home: box.home, sessionID: "mine" })
    t.after(() => source.close())
    await source.refresh()
    assert.equal(source.tree().units[0]?.request.content, "my work")
  })

  it("shows an empty flow, not another session, until its own is written", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "other", "parallel work", 5_000)

    const source = createTranscriptSource({ cwd: CWD, home: box.home, sessionID: "mine" })
    t.after(() => source.close())
    assert.deepEqual(source.tree(), { sessionID: "mine", units: [] })
    writeTranscript(box.dir, "mine", "my work", 1_000)
    assert.equal(source.tree().units[0]?.request.content, "my work")
  })

  it("finds its session after it moved to another project directory", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    const moved = join(box.home, ".claude", "projects", "-elsewhere")
    mkdirSync(moved)
    writeTranscript(moved, "mine", "my work", 1_000)

    const source = createTranscriptSource({ cwd: CWD, home: box.home, sessionID: "mine" })
    t.after(() => source.close())
    assert.equal(source.tree().sessionID, "mine")
  })

  it("follows the tool call to the session that replaced its own after /clear", async (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    const now = Date.now() / 1000
    writeTranscript(box.dir, "before", "old work", now - 60)
    writeTranscript(box.dir, "after", "new work", now - 30)
    appendFileSync(
      join(box.dir, "after.jsonl"),
      `\n${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "flow_open" }] } })}`,
    )
    writeTranscript(box.dir, "parallel", "someone else", now)

    const source = createTranscriptSource({ cwd: CWD, home: box.home, sessionID: "before" })
    t.after(() => source.close())
    await source.refresh("toolu_1")
    assert.equal(source.tree().sessionID, "after")
    assert.equal(findTranscriptByToolUse("toolu_unknown", { cwd: CWD, home: box.home }), undefined)
  })

  it("grafts a sub-agent's own transcript under its launch", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "s1", "delegate it", 1_000)
    const launch = { type: "tool_use", id: "tu1", name: "Agent", input: { subagent_type: "Explore", prompt: "Look" } }
    const result = { type: "tool_result", tool_use_id: "tu1", content: "launched" }
    appendFileSync(
      join(box.dir, "s1.jsonl"),
      [
        "",
        JSON.stringify({ type: "assistant", requestId: "r2", message: { content: [launch] } }),
        JSON.stringify({
          type: "user",
          toolUseResult: { status: "async_launched", agentId: "abc" },
          message: { content: [result] },
        }),
      ].join("\n"),
    )
    mkdirSync(join(box.dir, "s1", "subagents"), { recursive: true })
    writeTranscript(join(box.dir, "s1", "subagents"), "agent-abc", "Look", 1_000)

    const source = createTranscriptSource({ cwd: CWD, home: box.home, sessionID: "s1" })
    t.after(() => source.close())
    const node = source.tree().units[0]!.steps[1]!.children[0]!.children[0]!
    assert.equal(node.subtask, true)
    assert.deepEqual(
      node.children.map((child) => child.type),
      ["user-request", "model-call", "answer"],
    )
  })

  it("keeps every launch and its report, expanding the first three", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    const ids = ["a", "b", "c", "d"]
    mkdirSync(join(box.dir, "s1", "subagents"), { recursive: true })
    for (const id of ids) {
      writeTranscript(join(box.dir, "s1", "subagents"), `agent-${id}`, "Look", 1_000)
    }
    writeTranscript(box.dir, "s1", "delegate it", 1_000)
    const records = ids.flatMap((id) => [
      { type: "assistant", requestId: `r-${id}`, message: { content: [{ type: "tool_use", id: `tu-${id}`, name: "Agent", input: {} }] } },
      {
        type: "user",
        toolUseResult: { status: "completed", agentId: id },
        message: { content: [{ type: "tool_result", tool_use_id: `tu-${id}`, content: `report ${id}` }] },
      },
    ])
    appendFileSync(join(box.dir, "s1.jsonl"), `\n${records.map((record) => JSON.stringify(record)).join("\n")}`)

    const launches = readTree(join(box.dir, "s1.jsonl")).units[0]!.steps.slice(1, 5).map((call) => call.children[0]!.children[0]!)
    assert.deepEqual(launches.map((node) => node.content), ["report a", "report b", "report c", "report d"])
    assert.deepEqual(launches.map((node) => node.children.length > 0), [true, true, true, false])
  })

  it("follows its session when it moves while the panel is open", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    writeTranscript(box.dir, "mine", "my work", 1_000)
    const source = createTranscriptSource({ cwd: CWD, home: box.home, sessionID: "mine" })
    t.after(() => source.close())
    assert.equal(source.tree().units.length, 1)

    const moved = join(box.home, ".claude", "projects", "-elsewhere")
    mkdirSync(moved)
    rmSync(join(box.dir, "mine.jsonl"))
    writeTranscript(moved, "mine", "my work, elsewhere", 2_000)
    assert.equal(source.tree().units[0]?.request.content, "my work, elsewhere")
  })

  it("traces a call made by a sub-agent to the session that owns it", (t) => {
    const box = sandbox()
    t.after(box.cleanup)
    const now = Date.now() / 1000
    writeTranscript(box.dir, "s1", "delegate it", now)
    mkdirSync(join(box.dir, "s1", "subagents"), { recursive: true })
    writeFileSync(
      join(box.dir, "s1", "subagents", "agent-abc.jsonl"),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_2", name: "flow_open" }] } }),
    )
    const found = findTranscriptByToolUse("toolu_2", { cwd: CWD, home: box.home })
    assert.equal(found, join(box.dir, "s1.jsonl"))
  })
})
