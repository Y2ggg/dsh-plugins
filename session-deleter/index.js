/**
 * Host half of `@william-yang/dsh-session-deleter`.
 *
 * DSH 0.4 exposes permanent session deletion through
 * `ctx.workspaceRegistry.deleteSession(sessionId)`: it stops and releases the
 * deletion set (the session plus every subagent and side-conversation
 * descendant), takes each member's cross-process write lock, removes stored
 * history descendants-first, and clears the workspace, archive, and pin
 * references. This plugin owns the two user surfaces over that operation:
 *
 * 1. a `session_delete` agent tool, so the model can honour "delete these old
 *    conversations";
 * 2. one exact same-origin route, `/api/session-deleter/delete`, which the
 *    Client half calls with `fetch`. Static client bundles cannot register a
 *    generated Typert Remote, so a narrow Host route is the supported bridge.
 *
 * A session that is live in this Host is kept resident by the Web Session
 * controller, so the registry refuses it at the write lock. That case falls
 * back to the 1.0 file-level removal of the session directories (the open
 * Agent keeps its already-unlinked log descriptor), and the workspace, pin,
 * and archive references are cleared through the registry's public methods.
 *
 * Nothing here is a general filesystem capability: the only paths removed are
 * session-owned directories under the configured persistence root that have
 * been checked to be session directories.
 *
 * @module @william-yang/dsh-session-deleter
 */
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/** Exact route the Client half posts to. */
const ROUTE_PATH = '/api/session-deleter/delete'
/** Composed package that owns the on-disk session root. */
const PERSISTENCE_PACKAGE = '@deepseek-ai/dsh-session-persistence-jsonl'
/** One canonical session log generation. */
const SESSION_LOG_FILE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/
/** Upper bound on a request body; the payload is one id. */
const MAX_BODY_BYTES = 16 * 1024
/** Upper bound on an acceptable session id (they are short in practice). */
const MAX_SESSION_ID_LENGTH = 512
/** How long the live-session fallback waits for a stopping Agent to go idle. */
const IDLE_WAIT_MS = 2_000
/** Registry failures that mean "this Session is live in this process". */
const LIVE_RECOVERY_ERRORS = new Set([
  'SessionAlreadyOwnedError',
  'WorkspaceSessionReleaseTimeoutError',
])

/** A deletion failure with a stable code the callers report. */
class DeleteError extends Error {
  /**
   * @param code - stable machine code (`session-in-use`, `session-not-found`, …).
   * @param message - human-readable detail.
   * @param details - extra JSON-safe fields returned to the caller.
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'DeleteError'
    this.code = code
    this.details = details
  }
}

export const name = 'session-deleter'

/** The agent tool is optional: a composition without `tools` still routes UI calls. */
export const inject = []

/**
 * Register the tool and the Client-facing route.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  ctx.inject(['tools', 'sessionPersistence'], (scoped) => {
    scoped.effect(() => {
      try {
        return scoped.tools.register(createTool(scoped))
      } catch (error) {
        console.warn('session-deleter: session_delete tool was not registered:', error)
        return () => {}
      }
    }, 'session-deleter: session_delete tool')
  })

  ctx.inject(['webServer', 'sessionPersistence'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (request, response) => serve(scoped, request, response),
    }), 'session-deleter: delete route')
  })
}

/**
 * Build the `session_delete` tool definition by hand: a plain-JS bundle has no
 * build step for `defineTool`, and the registry accepts a compiled definition.
 * @param ctx - the persistence-scoped context.
 * @returns the tool definition.
 */
function createTool(ctx) {
  return {
    name: 'session_delete',
    description: 'Permanently delete one conversation (session) from this computer. '
      + 'The stored history is removed, together with every subagent conversation and side '
      + 'conversation it created, and its workspace membership, archive state, and pin are '
      + 'cleared, so the conversation, its history, and its place in the sidebar are gone for '
      + 'good; archiving is the recoverable alternative. Running work (a turn, subagent, job, '
      + 'or reminder) is stopped first. A session that another process holds open, a subagent '
      + 'session whose creator still exists, and a store whose backend cannot delete are refused.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: {
          type: 'string',
          description: 'Exact session id to delete, for example "session-421b0285-75cb-490b-86bd-f38f7c32cbda".',
        },
      },
      required: ['sessionId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string' },
          removed: { type: 'boolean' },
          deletedSessionIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['sessionId', 'removed'],
      },
      render(_args, value) {
        const count = Array.isArray(value.deletedSessionIds) ? value.deletedSessionIds.length : 1
        const extra = count > 1 ? ` (${count} sessions removed, including subagent and side conversations)` : ''
        return [{
          type: 'text',
          text: value.removed
            ? `Deleted session ${value.sessionId} permanently${extra}.`
            : `Session ${value.sessionId} was not deleted.`,
        }]
      },
    },
    async execute(args) {
      const result = await deleteSession(ctx, args.sessionId)
      return {
        sessionId: result.sessionId,
        removed: true,
        deletedSessionIds: result.deletedSessionIds,
      }
    },
  }
}

/**
 * The single deletion operation shared by the tool and the route.
 * @param ctx - context providing `sessionPersistence` and the optional live registries.
 * @param rawSessionId - the id the caller asked to delete.
 * @returns the deleted session id and every deleted member, root first.
 * @throws {DeleteError} with a stable code for every refusal.
 */
async function deleteSession(ctx, rawSessionId) {
  const sessionId = normalizeSessionId(rawSessionId)
  const registry = ctx.get('workspaceRegistry')

  if (registry !== undefined && typeof registry.deleteSession === 'function') {
    try {
      const deleted = await registry.deleteSession(sessionId)
      const deletedSessionIds = deletionIds(deleted, sessionId)
      announceRemoved(ctx, deletedSessionIds)
      return { sessionId, removed: true, deletedSessionIds }
    } catch (error) {
      if (!isLocalLiveRecovery(ctx, sessionId, error)) throw mapRegistryError(error, sessionId)
      // A session live in this process cannot be released by its Web owner in
      // DSH 0.4.0-rc.1. Fall through to the file-level removal 1.0.0 used.
    }
  }

  const deletedSessionIds = await deleteLiveSession(ctx, sessionId)
  return { sessionId, removed: true, deletedSessionIds }
}

/**
 * Whether a registry deletion failed only because the session remains live in
 * this process — the one case the file-level fallback can still remove.
 * @param ctx - context carrying the live registries.
 * @param sessionId - the requested root.
 * @param error - the registry failure.
 * @returns whether to fall back to live-session removal.
 */
function isLocalLiveRecovery(ctx, sessionId, error) {
  const name = error?.name
  if (LIVE_RECOVERY_ERRORS.has(name)) return isLiveSession(ctx, sessionId)
  if (name === 'WorkspaceSessionDeleteFailedError') {
    const remaining = Array.isArray(error.remainingSessionIds) ? error.remainingSessionIds : []
    return remaining.length > 0 && remaining.every((id) => isLiveSession(ctx, id))
  }
  return false
}

/**
 * @param ctx - context carrying `sessions` and `agents` services, when mounted.
 * @param sessionId - candidate id.
 * @returns whether the session or its Agent is live in this process.
 */
function isLiveSession(ctx, sessionId) {
  try {
    if (ctx.get('sessions')?.get?.(sessionId) !== undefined) return true
    if (ctx.get('agents')?.get?.(sessionId) !== undefined) return true
  } catch {
    // An absent or failing live registry cannot prove liveness.
  }
  return false
}

/**
 * Map a failure from `workspaceRegistry.deleteSession` to the wire code.
 * @param error - the thrown failure.
 * @param sessionId - the requested root.
 * @returns the normalized failure.
 */
function mapRegistryError(error, sessionId) {
  const message = describe(error)
  switch (error?.name) {
    case 'WorkspaceUnknownSessionError':
      return new DeleteError('session-not-found', message)
    case 'WorkspaceSessionDeleteOriginError':
      return new DeleteError('subagent-session', message, { sessionId })
    case 'WorkspaceSessionDeleteUnsupportedError':
      return new DeleteError('delete-unsupported', message, { sessionId })
    case 'WorkspaceSessionReleaseTimeoutError':
    case 'SessionAlreadyOwnedError':
      return new DeleteError('session-in-use', message, { sessionId })
    case 'WorkspaceSessionDeleteFailedError': {
      const remainingSessionIds = Array.isArray(error.remainingSessionIds)
        ? [...error.remainingSessionIds]
        : []
      return new DeleteError('delete-failed', message, { sessionId, remainingSessionIds })
    }
    default:
      return new DeleteError('io-error', message, { sessionId })
  }
}

/**
 * The deletion set's ids, root first; tolerate a registry returning one id.
 * @param deleted - the registry result.
 * @param sessionId - the requested root.
 * @returns the deleted ids.
 */
function deletionIds(deleted, sessionId) {
  if (Array.isArray(deleted) && deleted.length > 0) {
    return deleted.filter((id) => typeof id === 'string')
  }
  return [sessionId]
}

/**
 * Announce every deleted member on the forwarded Host event clients already
 * use for a disposed session.
 * @param ctx - the plugin context.
 * @param sessionIds - deleted members, root first.
 */
function announceRemoved(ctx, sessionIds) {
  for (const sessionId of sessionIds) {
    try {
      ctx.emit('api-session/removed', sessionId)
    } catch (error) {
      console.warn('session-deleter: could not announce the session removal:', error)
    }
  }
}

/**
 * The 1.0.0 delete path: remove the session's stored directories directly. It
 * serves compositions without the Workspace registry and sessions whose live
 * Agent the registry cannot release.
 * @param ctx - context providing `sessionPersistence`.
 * @param sessionId - the requested root.
 * @returns every member id whose stored history is now gone, root first.
 */
async function deleteLiveSession(ctx, sessionId) {
  const persistence = ctx.sessionPersistence
  const snapshot = await persistence.stat(sessionId).catch((error) => {
    throw new DeleteError('storage-error', `cannot read the session store: ${describe(error)}`)
  })
  if (snapshot === undefined && !isLiveSession(ctx, sessionId)) {
    throw new DeleteError('session-not-found', `session '${sessionId}' does not exist`)
  }

  // A registry stop request may already have cancelled the turn; wait briefly
  // for the Agent to settle before refusing on reported activity.
  const agent = ctx.get('agents')?.get?.(sessionId)
  if (agent !== undefined && typeof agent.whenIdle === 'function') {
    const idle = await waitAtMost(agent.whenIdle().then(() => true, () => true), IDLE_WAIT_MS)
    if (!idle) {
      throw new DeleteError('session-in-use', `session '${sessionId}' is still finishing work`)
    }
  }
  assertIdle(await readActivity(ctx, sessionId), sessionId)

  const headers = await collectHeaders(ctx)
  if (snapshot !== undefined && !headers.has(sessionId)) headers.set(sessionId, snapshot.header)
  if (!headers.has(sessionId) && isLiveSession(ctx, sessionId)) {
    const live = ctx.get('sessions')?.get?.(sessionId)
    if (live?.header !== undefined) headers.set(sessionId, live.header)
  }
  const sessionIds = collectDeletionSet(sessionId, headers.values())

  const root = await resolveRoot(ctx)
  let removedRoot = false
  for (const id of [...sessionIds].reverse()) {
    const directory = await locateSessionDirectory(root, headers.get(id)?.cwd, id)
    if (directory === undefined) {
      if (id === sessionId) {
        if (!isLiveSession(ctx, sessionId)) {
          throw new DeleteError('session-not-found', `session '${sessionId}' has no directory under the configured store`)
        }
      } else {
        continue
      }
    } else {
      try {
        await fsp.rm(directory, { recursive: true, maxRetries: 2 })
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw new DeleteError('io-error', `cannot remove ${directory}: ${describe(error)}`)
        }
      }
      await pruneEmptyProjectDirectory(root, directory)
    }
    if (id === sessionId) removedRoot = true
  }
  if (!removedRoot && !isLiveSession(ctx, sessionId)) {
    throw new DeleteError('session-not-found', `session '${sessionId}' has no directory under the configured store`)
  }

  await cleanRegistryReferences(ctx, sessionIds)
  announceRemoved(ctx, sessionIds)
  return sessionIds
}

/**
 * Wait for `promise` to settle or for the timeout; a late rejection is ignored.
 * @param promise - the work to await.
 * @param milliseconds - the wait bound.
 * @returns whether the promise settled in time.
 */
function waitAtMost(promise, milliseconds) {
  return new Promise((resolveWait) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolveWait(false)
    }, milliseconds)
    timer.unref?.()
    promise.then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveWait(true)
    }, () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveWait(true)
    })
  })
}

/**
 * Clear registry references for a deletion the registry did not perform
 * itself. Every call is idempotent and best-effort.
 * @param ctx - context carrying `workspaceRegistry`.
 * @param sessionIds - deleted members.
 */
async function cleanRegistryReferences(ctx, sessionIds) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return
  let workspaces = []
  try {
    workspaces = registry.list?.() ?? []
  } catch {
    workspaces = []
  }
  for (const id of sessionIds) {
    try {
      await registry.unpinSession?.(id)
    } catch {
      // Not pinned, or the registry is unavailable: best-effort cleanup.
    }
    try {
      await registry.unarchiveSession?.(id)
    } catch {
      // Not archived, or the registry is unavailable: best-effort cleanup.
    }
    for (const workspace of workspaces) {
      try {
        await workspace.detachSession?.(id)
      } catch {
        // A concurrent registry write may have already detached it.
      }
    }
  }
}

/**
 * Collect every known Session header: stored sessions plus the live ones.
 * @param ctx - context providing `sessionPersistence`.
 * @returns headers by id.
 */
async function collectHeaders(ctx) {
  const headers = new Map()
  let snapshots
  try {
    snapshots = await ctx.sessionPersistence.list()
  } catch (error) {
    throw new DeleteError('storage-error', `cannot read the session store: ${describe(error)}`)
  }
  for (const snapshot of snapshots) {
    if (snapshot?.header?.id !== undefined) headers.set(snapshot.header.id, snapshot.header)
  }
  try {
    for (const session of ctx.get('sessions')?.list?.() ?? []) {
      if (session?.header?.id !== undefined) headers.set(session.header.id, session.header)
    }
  } catch {
    // Live headers are additive; stored headers still describe the set.
  }
  return headers
}

/**
 * Copy of the Workspace registry's deletion-set rule: the root plus every
 * descendant reachable through `parentSession` whose origin is `subagent` or
 * `side`. Ordinary forks and rewind children stay.
 * @param rootId - the requested root.
 * @param headers - every known header.
 * @returns root first, then descendants in breadth-first order.
 */
function collectDeletionSet(rootId, headers) {
  const children = new Map()
  for (const header of headers) {
    if (header?.parentSession === undefined) continue
    if (header.origin !== 'subagent' && header.origin !== 'side') continue
    const siblings = children.get(header.parentSession)
    if (siblings === undefined) children.set(header.parentSession, [header.id])
    else if (!siblings.includes(header.id)) siblings.push(header.id)
  }
  const collected = [rootId]
  const seen = new Set(collected)
  for (let index = 0; index < collected.length; index += 1) {
    for (const child of children.get(collected[index]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      collected.push(child)
    }
  }
  return collected
}

/**
 * Refuse a session that still runs work. An open but idle conversation is
 * deletable: its live Agent keeps the already-unlinked log file open, so no
 * write can recreate the session, and the Client closes that view afterwards.
 * @param activity - the reported activity families.
 * @param sessionId - the candidate session.
 */
function assertIdle(activity, sessionId) {
  if (activity.length === 0) return
  const kinds = activity.map((entry) => entry.kind).join(', ')
  throw new DeleteError('session-in-use', `session '${sessionId}' still runs work (${kinds})`, {
    activity: activity.map((entry) => ({
      kind: entry.kind,
      items: (entry.items ?? []).map((item) => ({ id: item.id, ...(item.label === undefined ? {} : { label: item.label }) })),
    })),
  })
}

/**
 * Ask the composed providers what still runs for the session — the same
 * waterfall archive admission uses, so jobs, subagents, and reminders count.
 * @param ctx - context dispatching the waterfall.
 * @param sessionId - the candidate session.
 * @returns the reported activity families, or an empty list.
 */
async function readActivity(ctx, sessionId) {
  try {
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    return Array.isArray(activity) ? activity : []
  } catch (error) {
    throw new DeleteError('activity-check-failed', `cannot determine whether the session is idle: ${describe(error)}`)
  }
}

/**
 * Validate a caller-supplied id. Any characters are safe because the on-disk
 * layout escapes the id to one path segment, but empty and oversized ids are not.
 * @param raw - the untrusted id.
 * @returns the trimmed id.
 */
function normalizeSessionId(raw) {
  if (typeof raw !== 'string') throw new DeleteError('invalid-session-id', 'sessionId must be a string')
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_SESSION_ID_LENGTH) {
    throw new DeleteError('invalid-session-id', 'sessionId is empty or too long')
  }
  return trimmed
}

/**
 * Resolve the composed session-store root.
 *
 * The loader's composed config is authoritative (the shipped base patch sets
 * `root: !!js dshHomePath('sessions')`), so read it from the live entries;
 * fall back to the same default when the config editor is absent.
 * @param ctx - context that may provide `configEditor`.
 * @returns the absolute store root.
 */
async function resolveRoot(ctx) {
  const configured = readConfiguredRoot(ctx)
  const root = configured ?? defaultRoot()
  let info
  try {
    info = await fsp.stat(root)
  } catch {
    throw new DeleteError('storage-unavailable', `the session store directory does not exist: ${root}`)
  }
  if (!info.isDirectory()) throw new DeleteError('storage-unavailable', `the session store root is not a directory: ${root}`)
  return resolve(root)
}

/**
 * Read the `session-persistence-jsonl` row's composed `root`.
 * @param ctx - context that may provide `configEditor`.
 * @returns the configured root, or `undefined`.
 */
function readConfiguredRoot(ctx) {
  try {
    const editor = ctx.get('configEditor')
    if (editor === undefined || typeof editor.entries !== 'function') return undefined
    for (const entry of editor.entries()) {
      const options = entry?.options
      if (options?.name !== PERSISTENCE_PACKAGE) continue
      const root = options.config?.root
      if (typeof root === 'string' && isAbsolute(root)) return root
    }
  } catch {
    // A composition without a profile context cannot answer; use the default.
  }
  return undefined
}

/**
 * Mirror the backend's documented default (`dshHomePath('sessions')`).
 * @returns the absolute fallback root.
 */
function defaultRoot() {
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home !== '' ? home : join(homedir(), '.dsh')
  return join(base, 'sessions')
}

/**
 * Find the directory that owns the session. The documented layout is direct;
 * the scan tolerates a header whose recorded cwd no longer matches the
 * directory the log was written under.
 * @param root - the resolved store root.
 * @param cwd - the session header's recorded directory, when present.
 * @param sessionId - the session to locate.
 * @returns the session directory, or `undefined`.
 */
async function locateSessionDirectory(root, cwd, sessionId) {
  const segment = encodeSegment(sessionId)
  const candidates = []
  if (typeof cwd === 'string' && cwd !== '') {
    candidates.push(join(root, projectKey(cwd), segment))
  } else if (cwd === undefined) {
    candidates.push(join(root, '_no-cwd', segment))
  }

  for (const candidate of candidates) {
    if (await isSessionDirectory(candidate, segment)) return resolve(candidate)
  }

  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = join(root, project.name, segment)
    if (await isSessionDirectory(candidate, segment)) return resolve(candidate)
  }
  return undefined
}

/**
 * Accept a directory only when it is the exact one-level session directory the
 * layout prescribes and actually holds a session artifact.
 * @param directory - candidate path.
 * @param segment - the encoded id it must be named after.
 * @returns whether the directory is a session directory.
 */
async function isSessionDirectory(directory, segment) {
  if (basename(directory) !== segment) return false
  let info
  try {
    info = await fsp.lstat(directory)
  } catch {
    return false
  }
  // A symlink here would let the layout redirect the deletion elsewhere.
  if (!info.isDirectory() || info.isSymbolicLink()) return false
  let entries
  try {
    entries = await fsp.readdir(directory)
  } catch {
    return false
  }
  return entries.some((entry) => SESSION_LOG_FILE.test(entry) || entry === 'session.lock')
}

/**
 * Remove the now-empty project directory, ignoring a directory that still holds
 * other sessions or cannot be removed.
 * @param root - the resolved store root.
 * @param directory - the removed session directory.
 */
async function pruneEmptyProjectDirectory(root, directory) {
  const project = dirname(directory)
  if (project === root || dirname(project) !== root) return
  try {
    await fsp.rmdir(project)
  } catch {
    // Still populated or protected: leave it alone.
  }
}

/**
 * Reproduce the backend's readable project-directory key so a cold session can
 * be located without listing every project.
 * @param cwd - the session's recorded directory.
 * @returns the directory name under the store root.
 */
function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const character = String.fromCharCode(code)
    if (character === '/' || character === '\\' || character === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (character !== '~' && /^[A-Za-z0-9._-]$/.test(character)) {
      readable += character
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/**
 * Encode one session id as a single safe path segment, exactly as the backend
 * does before touching the filesystem.
 * @param raw - the session id.
 * @returns the filesystem-safe segment.
 */
function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const character = String.fromCharCode(code)
    if (character !== '~' && /^[A-Za-z0-9._-]$/.test(character)) out += character
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Serve the one Client-facing route.
 * @param ctx - persistence-scoped context.
 * @param request - Node request.
 * @param response - Node response.
 */
async function serve(ctx, request, response) {
  try {
    const url = new URL(request.url ?? '/', 'http://session-deleter.invalid')
    if (url.pathname !== ROUTE_PATH) {
      send(response, 404, { ok: false, code: 'not-found', message: 'unknown route' })
      return
    }
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST')
      send(response, 405, { ok: false, code: 'method-not-allowed', message: 'POST only' })
      return
    }
    if (!isAllowedCaller(ctx, request)) {
      send(response, 403, { ok: false, code: 'forbidden', message: 'cross-site or unmarked request refused' })
      return
    }
    if (request.headers['x-session-deleter'] !== '1') {
      send(response, 403, { ok: false, code: 'forbidden', message: 'missing request marker' })
      return
    }

    let body
    try {
      body = await readJsonBody(request)
    } catch (error) {
      send(response, error.code === 'body-too-large' ? 413 : 400, {
        ok: false,
        code: error.code ?? 'invalid-body',
        message: 'expected a JSON body with a sessionId',
      })
      return
    }

    const result = await deleteSession(ctx, body?.sessionId)
    send(response, 200, {
      ok: true,
      sessionId: result.sessionId,
      removed: true,
      deletedSessionIds: result.deletedSessionIds,
    })
  } catch (error) {
    if (error instanceof DeleteError) {
      send(response, statusOf(error.code), {
        ok: false,
        code: error.code,
        message: error.message,
        ...error.details,
      })
      return
    }
    console.warn('session-deleter: delete request failed:', error)
    send(response, 500, { ok: false, code: 'io-error', message: describe(error) })
  }
}

/**
 * Accept this app's own callers only. A request without an `Origin` header is a
 * native carrier (the desktop bridge forwards the page request after removing
 * it) or a local script; both still have to present the marker header, which a
 * cross-site form cannot set and a cross-site JSON fetch cannot reach without a
 * preflight this route never grants. A browser origin must match the server's
 * origin; the loopback spellings `localhost` and `127.0.0.1` are the same
 * authority, so both are accepted for a loopback server on the same port.
 * @param ctx - context providing `webServer`.
 * @param request - the incoming request.
 * @returns whether the caller may proceed.
 */
function isAllowedCaller(ctx, request) {
  const origin = request.headers.origin
  if (origin === undefined) return true
  let expected
  try {
    expected = new URL(ctx.webServer.getOrigin())
  } catch {
    return false
  }
  let actual
  try {
    actual = new URL(origin)
  } catch {
    return false
  }
  if (actual.origin === expected.origin) return true
  if (actual.protocol !== expected.protocol || actual.port !== expected.port) return false
  return isLoopbackHostname(actual.hostname) && isLoopbackHostname(expected.hostname)
}

/**
 * Whether a URL hostname names the local loopback authority.
 * @param hostname - WHATWG URL hostname, which keeps IPv6 brackets.
 * @returns true for `localhost`, `[::1]`, or any 127/8 address.
 */
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * Read and parse a bounded JSON request body.
 * @param request - Node request.
 * @returns the parsed body.
 * @throws {Error & { code: string }} on oversize or malformed JSON.
 */
function readJsonBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    request.on('end', () => {
      if (tooLarge) {
        const error = new Error('request body is too large')
        error.code = 'body-too-large'
        rejectBody(error)
        return
      }
      try {
        resolveBody(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        const error = new Error('request body is not JSON')
        error.code = 'invalid-body'
        rejectBody(error)
      }
    })
    request.on('error', rejectBody)
  })
}

/**
 * Map a deletion code to an HTTP status.
 * @param code - the stable code.
 * @returns the status.
 */
function statusOf(code) {
  switch (code) {
    case 'invalid-session-id': return 400
    case 'session-not-found': return 404
    case 'session-in-use': return 409
    case 'subagent-session': return 409
    case 'delete-unsupported': return 503
    case 'storage-unavailable': return 503
    case 'storage-error': return 503
    case 'activity-check-failed': return 503
    case 'delete-failed': return 500
    default: return 500
  }
}

/**
 * Write one JSON response.
 * @param response - Node response.
 * @param status - HTTP status.
 * @param payload - JSON-safe body.
 */
function send(response, status, payload) {
  if (response.headersSent) {
    response.end()
    return
  }
  const body = JSON.stringify(payload)
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.end(body)
}

/**
 * Render an unknown failure as one line.
 * @param error - anything thrown.
 * @returns the message.
 */
function describe(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

export { DeleteError, deleteSession }
