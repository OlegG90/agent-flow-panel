import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync, watch } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { FlowTree } from "../../flow/types.ts"
import { BaseSessionTracker, type FlowStoreLike } from "../../flow/tracker.ts"
import { reduceTranscript } from "./transcript.ts"

/**
 * Claude Code stores transcripts as
 * `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`, where the directory
 * name is the working directory with every character outside [a-zA-Z0-9-]
 * replaced by a dash. Verified against every project directory on disk.
 */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-")
}

export interface TranscriptRef {
  path: string
  sessionID: string
  modifiedAt: number
}

export interface DiscoveryOptions {
  cwd?: string
  home?: string
  /** The session being served; without it the newest transcript is shown. */
  sessionID?: string
}

function projectsRoot(options: DiscoveryOptions): string {
  return join(options.home ?? homedir(), ".claude", "projects")
}

function projectDir(options: DiscoveryOptions): string {
  const cwd = options.cwd ?? process.cwd()
  return join(projectsRoot(options), encodeProjectDir(cwd))
}

/** Every transcript recorded for this working directory, newest first. */
export function listTranscripts(options: DiscoveryOptions = {}): TranscriptRef[] {
  return transcriptsIn(projectDir(options))
}

function transcriptsIn(dir: string): TranscriptRef[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const refs: TranscriptRef[] = []
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) {
      continue
    }
    const path = join(dir, entry)
    try {
      refs.push({
        path,
        sessionID: entry.slice(0, -".jsonl".length),
        modifiedAt: statSync(path).mtimeMs,
      })
    } catch {
      // raced with a delete; skip it
    }
  }
  return refs.sort((a, b) => b.modifiedAt - a.modifiedAt)
}

/** The newest transcript for this directory: the best guess when the session is unknown. */
export function findActiveTranscript(options: DiscoveryOptions = {}): TranscriptRef | undefined {
  return listTranscripts(options)[0]
}

/** Every transcript of every project: a session that changes directory moves with it. */
function allTranscripts(options: DiscoveryOptions): TranscriptRef[] {
  try {
    return readdirSync(projectsRoot(options), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => transcriptsIn(join(projectsRoot(options), entry.name)))
  } catch {
    return []
  }
}

export function findTranscript(sessionID: string, options: DiscoveryOptions = {}): TranscriptRef | undefined {
  const isSession = (ref: TranscriptRef): boolean => ref.sessionID === sessionID
  return listTranscripts(options).find(isSession) ?? allTranscripts(options).find(isSession)
}

const RECENT_MS = 10 * 60_000
const TAIL_BYTES = 1024 * 1024

function readTail(path: string): string {
  let file: number | undefined
  try {
    file = openSync(path, "r")
    const { size } = statSync(path)
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES))
    const read = readSync(file, buffer, 0, buffer.length, size - buffer.length)
    return buffer.toString("utf8", 0, read)
  } catch {
    return ""
  } finally {
    if (file !== undefined) {
      closeSync(file)
    }
  }
}

/** The transcript that recorded this tool call. The call is still running, so it is near the end. */
export function findTranscriptByToolUse(
  toolUseID: string,
  options: DiscoveryOptions = {},
): TranscriptRef | undefined {
  const since = Date.now() - RECENT_MS
  const marker = `"id":"${toolUseID}"`
  return allTranscripts(options)
    .filter((ref) => ref.modifiedAt >= since)
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .find((ref) => readTail(ref.path).includes(marker))
}

/** One transcript file, re-reduced when it changed since the last read. */
class TranscriptStore implements FlowStoreLike {
  private cached: FlowTree
  private cachedAt = -1
  private readonly path: string
  private readonly sessionID: string

  constructor(path: string, sessionID: string) {
    this.path = path
    this.sessionID = sessionID
    this.cached = { sessionID, units: [] }
  }

  tree(): FlowTree {
    try {
      const modified = statSync(this.path).mtimeMs
      if (modified !== this.cachedAt) {
        this.cached = reduceTranscript(readFileSync(this.path, "utf8").split("\n"), this.sessionID)
        this.cachedAt = modified
      }
    } catch {
      // Not written yet, or cleaned up: whatever was read last still stands.
    }
    return structuredClone(this.cached)
  }
}

/** Grafts sub-agents, whose transcripts sit in `<session-id>/subagents/` next to the session's own. */
class TranscriptTracker extends BaseSessionTracker<TranscriptStore> {
  private readonly ref: TranscriptRef

  constructor(ref: TranscriptRef) {
    super()
    this.ref = ref
    this.setActiveSession(ref.sessionID)
  }

  protected createStore(id: string): TranscriptStore {
    const { path, sessionID } = this.ref
    const file =
      id === sessionID
        ? path
        : join(dirname(path), basename(path, ".jsonl"), "subagents", `agent-${basename(id)}.jsonl`)
    return new TranscriptStore(file, id)
  }

  protected override ownTree(id: string): FlowTree {
    return this.storeFor(id).tree()
  }
}

/** A transcript with its sub-agents expanded, read once. */
export function readTree(ref: TranscriptRef): FlowTree {
  return new TranscriptTracker(ref).tree()
}

export interface TranscriptSource {
  /** Current tree; files that did not change since the last read are not re-reduced. */
  tree(): FlowTree
  /** Re-resolve the session: the one that made this tool call, if it can be told. */
  refresh(toolUseID?: string): Promise<void>
  onChange(listener: () => void): void
  close(): void
}

const LOOKUP_ATTEMPTS = 4
const LOOKUP_DELAY_MS = 150

/**
 * Watches the session's transcripts and re-reduces on change.
 *
 * Re-reducing the whole file rather than tailing it keeps the reducer pure and
 * costs ~17ms on a 2.8MB transcript; the panel server already coalesces
 * frames, so the rate is bounded regardless.
 */
export function createTranscriptSource(options: DiscoveryOptions = {}): TranscriptSource {
  let sessionID = options.sessionID
  let tracker: TranscriptTracker | undefined
  let current: TranscriptRef | undefined
  let listener: (() => void) | undefined
  let watcher: ReturnType<typeof watch> | undefined
  let watched: string | undefined

  const resolve = (): void => {
    // A known session without a transcript yet shows an empty flow: falling
    // back to the newest file would show somebody else's.
    const ref = sessionID ? findTranscript(sessionID, options) : findActiveTranscript(options)
    if (ref && ref.path !== current?.path) {
      current = ref
      tracker = new TranscriptTracker(ref)
    }
    watchDirectory(current ? dirname(current.path) : projectDir(options))
  }

  const watchDirectory = (dir: string): void => {
    if (watched === dir) {
      return
    }
    watcher?.close()
    watcher = undefined
    watched = undefined
    try {
      // Recursive, because sub-agents write into a directory of their own.
      watcher = watch(dir, { persistent: false, recursive: true }, (_event, file) => {
        if (sessionID && file && !file.startsWith(sessionID)) {
          return
        }
        if (!sessionID || !current) {
          resolve()
        }
        listener?.()
      })
      watcher.on("error", () => {})
      watched = dir
    } catch {
      // No transcript directory yet: the panel simply shows an empty flow.
    }
  }

  resolve()

  return {
    tree(): FlowTree {
      if (!tracker) {
        resolve()
      }
      return tracker?.tree() ?? { sessionID: sessionID ?? "", units: [] }
    },
    async refresh(toolUseID?: string): Promise<void> {
      // /clear starts a new session but keeps this server and its environment,
      // so the session id it was started with goes stale; the call does not.
      for (let attempt = 0; toolUseID && attempt < LOOKUP_ATTEMPTS; attempt++) {
        const caller = findTranscriptByToolUse(toolUseID, options)
        if (caller) {
          sessionID = caller.sessionID
          break
        }
        // The call may reach us before its line reaches the disk.
        await new Promise((done) => setTimeout(done, LOOKUP_DELAY_MS))
      }
      resolve()
    },
    onChange(next: () => void): void {
      listener = next
    },
    close(): void {
      watcher?.close()
      watcher = undefined
      listener = undefined
    },
  }
}
