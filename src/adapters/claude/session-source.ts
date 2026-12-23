import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, watch } from "node:fs"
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

function projectDirs(options: DiscoveryOptions): string[] {
  try {
    return readdirSync(projectsRoot(options), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(projectsRoot(options), entry.name))
  } catch {
    return []
  }
}

/** Looks in every project, because a session that changes directory takes its transcript along. */
export function findTranscript(sessionID: string, options: DiscoveryOptions = {}): string | undefined {
  return projectDirs(options)
    .map((dir) => join(dir, `${sessionID}.jsonl`))
    .flatMap((path) => {
      const stats = statSync(path, { throwIfNoEntry: false })
      return stats ? [{ path, modifiedAt: stats.mtimeMs }] : []
    })
    .sort((a, b) => b.modifiedAt - a.modifiedAt)[0]?.path
}

/** Sub-agents of a session write next to its transcript, in a directory named after it. */
function subagentsDir(path: string): string {
  return join(dirname(path), basename(path, ".jsonl"), "subagents")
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

/**
 * The session transcript behind a tool call, made by the session or one of its
 * sub-agents. The call is still running, so it is near the end of a recent file.
 */
export function findTranscriptByToolUse(
  toolUseID: string,
  options: DiscoveryOptions = {},
  likely?: string,
): string | undefined {
  const since = Date.now() - RECENT_MS
  const holdsCall = (path: string): boolean => readTail(path).includes(`"id":"${toolUseID}"`)
  const isCaller = (path: string): boolean =>
    holdsCall(path) ||
    transcriptsIn(subagentsDir(path)).some((ref) => ref.modifiedAt >= since && holdsCall(ref.path))
  if (likely && isCaller(likely)) {
    return likely
  }
  return projectDirs(options)
    .flatMap(transcriptsIn)
    .filter((ref) => ref.modifiedAt >= since && ref.path !== likely)
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .find((ref) => isCaller(ref.path))?.path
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

/** Grafts each sub-agent's own transcript under its launch. */
class TranscriptTracker extends BaseSessionTracker<TranscriptStore> {
  // A launch node here carries the sub-agent's report, which folding would hide.
  protected override readonly foldsExtraLaunches = false
  readonly path: string
  private readonly sessionID: string

  constructor(path: string) {
    super()
    this.path = path
    this.sessionID = basename(path, ".jsonl")
    this.setActiveSession(this.sessionID)
  }

  protected createStore(id: string): TranscriptStore {
    const path = id === this.sessionID ? this.path : join(subagentsDir(this.path), `agent-${basename(id)}.jsonl`)
    return new TranscriptStore(path, id)
  }

  protected override ownTree(id: string): FlowTree {
    return this.storeFor(id).tree()
  }
}

/** A transcript with its sub-agents expanded, read once. */
export function readTree(path: string): FlowTree {
  return new TranscriptTracker(path).tree()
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
  let listener: (() => void) | undefined
  let watcher: ReturnType<typeof watch> | undefined
  let watched: string | undefined

  const show = (path: string | undefined): void => {
    if (path && path !== tracker?.path) {
      tracker = new TranscriptTracker(path)
    }
    watchDirectory(tracker ? dirname(tracker.path) : projectDir(options))
  }

  // A known session without a transcript yet shows an empty flow: falling back
  // to the newest file would show somebody else's.
  const resolve = (): void =>
    show(sessionID ? findTranscript(sessionID, options) : findActiveTranscript(options)?.path)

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
        if (!sessionID) {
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
      // Not written yet, or moved along with a session that changed directory.
      if (!tracker || !existsSync(tracker.path)) {
        resolve()
      }
      return tracker?.tree() ?? { sessionID: sessionID ?? "", units: [] }
    },
    async refresh(toolUseID?: string): Promise<void> {
      // /clear starts a new session but keeps this server and its environment,
      // so the session id it was started with goes stale; the call does not.
      for (let attempt = 0; toolUseID && attempt < LOOKUP_ATTEMPTS; attempt++) {
        const caller = findTranscriptByToolUse(toolUseID, options, tracker?.path)
        if (caller) {
          sessionID = basename(caller, ".jsonl")
          show(caller)
          return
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
