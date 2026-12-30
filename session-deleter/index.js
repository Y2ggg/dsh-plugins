/**
 * Host half of `@william-yang/dsh-session-deleter`.
 *
 * DSH 0.4 exposes permanent session deletion through
 * `ctx.workspaceRegistry.deleteSession(sessionId)`: it stops and releases the
 * deletion set (the session plus every subagent and side-conversation
 * descendant), takes each member's cross-process write lock, removes stored
 * history descendants-first, and clears the workspace, archive, and pin
 * references. This plugin owns the user surfaces over that operation:
 *
 * 1. a `session_delete` agent tool, so the model can honour "delete these old
 *    conversations";
 * 2. exact same-origin routes: `/api/session-deleter/delete` and the read-only
 *    `/api/session-deleter/tombstones`, which the Client half calls with
 *    `fetch`. Static client bundles cannot register a generated Typert Remote,
 *    so narrow Host routes are the supported bridge;
 * 3. the `session_cleanup` maintenance tool, the delayed startup sweep, and
 *    the `workspace/session-deleted` cleanup listener.
 *
 * A session that is live in this Host is kept resident by the Web Session
 * controller, so the registry refuses it at the write lock. That case falls
 * back to the 1.0 file-level removal of the session directories (the open
 * Agent keeps its already-unlinked log descriptor), and the workspace, pin,
 * and archive references are cleared through the registry's public methods.
 *
 * Deleting a session is not a transaction, so this plugin also catches the
 * derived leftovers that the store deletion does not own:
 *
 * - projection-cache records, empty project directories, and open browser
 *   drafts for the deleted session;
 * - the search index notification when the file-level fallback bypasses the
 *   persistence backend;
 * - stale projection-cache records, workspace/archive/pin references, and
 *   empty project directories, swept at startup and by a manual tool;
 * - unreferenced attachment objects, reclaimed only by the explicit
 *   `session_cleanup` maintenance tool, after a reference scan over every
 *   remaining session log, with a grace period and a dry-run default.
 *
 * Live sessions deleted through the fallback remain resident in the Host
 * until it restarts. A Host-side tombstone set returned to the Client keeps
 * those ghost rows hidden and removes their drafts after a page refresh.
 *
 * Nothing here is a general filesystem capability: session logs are removed
 * only through checked session directories under the configured persistence
 * root; maintenance additionally removes matching projection-cache records,
 * empty project directories, and (only when explicitly requested) attachment
 * objects with no reference in any remaining session log.
 *
 * @module @william-yang/dsh-session-deleter
 */
import { promises as fsp } from 'node:fs'
import { resolve } from 'node:path'
import { cleanupDeletedArtifacts, runCleanup } from './cleanup.js'
import { locateSessionDirectory, pruneEmptyProjectDirectory, sessionsRoot } from './paths.js'

/** Exact route the Client half posts to. */
const ROUTE_PATH = '/api/session-deleter/delete'
/** Exact route the Client half reads tombstones from. */
const TOMBSTONES_PATH = '/api/session-deleter/tombstones'
/** Upper bound on a request body; the payload is one id. */
const MAX_BODY_BYTES = 16 * 1024
/** Upper bound on an acceptable session id (they are short in practice). */
const MAX_SESSION_ID_LENGTH = 512
/** How long the live-session fallback waits for a stopping Agent to go idle. */
const IDLE_WAIT_MS = 2_000
/** Delay that keeps startup cleanup out of the plugin-loading critical path. */
const STARTUP_CLEANUP_DELAY_MS = 2_000
/** Delay before re-checking projection references a live Agent may rewrite on dispose. */
const DEFERRED_CACHE_CLEANUP_MS = 2_000
/** Default age floor for attachment and request-image cache removal. */
const DEFAULT_GRACE_DAYS = 7
/** Upper bound accepted for the grace period in days. */
const MAX_GRACE_DAYS = 3_650
/** Output-schema fields returned by the `session_cleanup` tool. */
const CLEANUP_REPORT_FIELDS = {
  applied: { type: 'boolean' },
  orphanProjectionCache: { type: 'number' },
  orphanProjectionCacheBytes: { type: 'number' },
  removedProjectionCache: { type: 'number' },
  deadWorkspaceReferences: { type: 'number' },
  removedWorkspaceReferences: { type: 'number' },
  emptyProjectDirectories: { type: 'number' },
  removedEmptyProjectDirectories: { type: 'number' },
  attachmentsScanned: { type: 'boolean' },
  attachmentsBlocked: { type: 'boolean' },
  scannedLogs: { type: 'number' },
  unreadableLogs: { type: 'number' },
  unreferencedAttachments: { type: 'number' },
  unreferencedAttachmentBytes: { type: 'number' },
  removedAttachments: { type: 'number' },
  removedAttachmentBytes: { type: 'number' },
  requestImagesIncluded: { type: 'boolean' },
  requestImageCandidates: { type: 'number' },
  removedRequestImages: { type: 'number' },
  removedRequestImageBytes: { type: 'number' },
  warnings: { type: 'array', items: { type: 'string' } },
}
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
 * Register the tools, the Client-facing routes, the deletion-event cleanup
 * listener, and the delayed startup sweep.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  const state = {
    tombstones: new Set(),
    announced: new Set(),
    deferredTimers: new Set(),
    deferredPending: new Set(),
  }

  // A preallocated id may be reused for a new session; a tombstone belongs to
  // the deleted lifecycle, not to the id forever.
  ctx.on('session/created', (session) => {
    const sessionId = session?.id ?? session?.header?.id
    if (typeof sessionId !== 'string') return
    state.tombstones.delete(sessionId)
    state.announced.delete(sessionId)
  })

  // The projection cache writes asynchronously when a live Session disposes.
  // Clean it now and once more after that write has settled.
  ctx.on('session/disposed', (session) => {
    const sessionId = session?.id ?? session?.header?.id
    if (typeof sessionId !== 'string' || !state.tombstones.has(sessionId)) return
    void cleanupDeletedArtifacts(ctx, [sessionId]).then((cleanup) => {
      for (const warning of cleanup.warnings) {
        console.warn(`session-deleter: cleanup after session disposal: ${warning}`)
      }
    }).catch((error) => {
      console.warn('session-deleter: cleanup after session disposal failed:', error)
    })
    scheduleDeferredCacheCleanup(ctx, [sessionId], state)
  })

  // Cleanups for deletions performed by another caller (or by the registry's
  // partial-success path). Our own calls also run cleanup explicitly; both
  // paths are idempotent.
  ctx.on('workspace/session-deleted', (request) => {
    const sessionIds = (Array.isArray(request?.sessionIds) ? request.sessionIds : [])
      .filter((id) => typeof id === 'string' && id !== '')
    if (sessionIds.length === 0) return
    return handleRegistryDeletion(ctx, state, sessionIds)
  })

  ctx.effect(() => () => {
    for (const timer of state.deferredTimers) clearTimeout(timer)
    state.deferredTimers.clear()
    state.deferredPending.clear()
  }, 'session-deleter: deferred cleanup timers')

  ctx.inject(['tools', 'sessionPersistence'], (scoped) => {
    scoped.effect(() => {
      try {
        return scoped.tools.register(createTool(scoped, state))
      } catch (error) {
        console.warn('session-deleter: session_delete tool was not registered:', error)
        return () => {}
      }
    }, 'session-deleter: session_delete tool')
    scoped.effect(() => {
      try {
        return scoped.tools.register(createCleanupTool(scoped, state))
      } catch (error) {
        console.warn('session-deleter: session_cleanup tool was not registered:', error)
        return () => {}
      }
    }, 'session-deleter: session_cleanup tool')
  })

  ctx.inject(['webServer', 'sessionPersistence'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (request, response) => serve(scoped, request, response, state),
    }), 'session-deleter: delete route')
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: TOMBSTONES_PATH,
      handler: (request, response) => serve(scoped, request, response, state),
    }), 'session-deleter: tombstones route')
  })

  ctx.inject(['sessionPersistence'], (scoped) => {
    scoped.effect(() => {
      let active = true
      const timer = setTimeout(() => {
        if (!active) return
        void startupCleanup(scoped, state).catch((error) => {
          console.warn('session-deleter: startup cleanup failed:', error)
        })
      }, STARTUP_CLEANUP_DELAY_MS)
      timer.unref?.()
      return () => {
        active = false
        clearTimeout(timer)
      }
    }, 'session-deleter: startup cleanup')
  })
}

/**
 * Build the `session_delete` tool definition by hand: a plain-JS bundle has no
 * build step for `defineTool`, and the registry accepts a compiled definition.
 * @param ctx - the persistence-scoped context.
 * @param state - per-activation deletion state (tombstones).
 * @returns the tool definition.
 */
function createTool(ctx, state) {
  return {
    name: 'session_delete',
    description: 'Permanently delete one conversation (session) from this computer. '
      + 'The stored history is removed, together with every subagent conversation and side '
      + 'conversation it created, and its workspace membership, archive state, and pin are '
      + 'cleared, together with its projection-cache record and any project directory left '
      + 'empty, so the conversation, its history, and its place in the sidebar are gone for '
      + 'good; archiving is the recoverable alternative. Open clients are notified and the '
      + 'search index is told to drop deleted non-live text. Shared attachments are kept; use '
      + 'session_cleanup to reclaim attachment objects that no remaining session references. '
      + 'Running work (a turn, subagent, job, or reminder) is stopped first. A session that '
      + 'another process holds open, a subagent session whose creator still exists, and a store '
      + 'whose backend cannot delete are refused. A session live in this DSH process is removed '
      + 'from storage and hidden in open clients; it may remain in the search index and can '
      + 'reappear after a full page refresh until DSH restarts.',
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
          cleanup: {
            type: 'object',
            additionalProperties: false,
            properties: {
              projectionCacheRemoved: { type: 'number' },
              emptyProjectDirectoriesRemoved: { type: 'number' },
              errors: { type: 'array', items: { type: 'string' } },
            },
            required: ['projectionCacheRemoved', 'emptyProjectDirectoriesRemoved', 'errors'],
          },
        },
        required: ['sessionId', 'removed'],
      },
      render(_args, value) {
        const count = Array.isArray(value.deletedSessionIds) ? value.deletedSessionIds.length : 1
        const extra = count > 1 ? ` (${count} sessions removed, including subagent and side conversations)` : ''
        const cleanup = value.cleanup
        let cleanupText = ''
        if (cleanup !== undefined && cleanup !== null) {
          const parts = []
          if (cleanup.projectionCacheRemoved > 0) {
            parts.push(`${cleanup.projectionCacheRemoved} projection-cache record(s)`)
          }
          if (cleanup.emptyProjectDirectoriesRemoved > 0) {
            parts.push(`${cleanup.emptyProjectDirectoriesRemoved} empty project director${cleanup.emptyProjectDirectoriesRemoved === 1 ? 'y' : 'ies'}`)
          }
          if (parts.length > 0) cleanupText = ` Also removed ${parts.join(' and ')}.`
          if (Array.isArray(cleanup.errors) && cleanup.errors.length > 0) {
            cleanupText += ` Cleanup warnings: ${cleanup.errors.join('; ')}.`
          }
        }
        return [{
          type: 'text',
          text: value.removed
            ? `Deleted session ${value.sessionId} permanently${extra}.${cleanupText}`
            : `Session ${value.sessionId} was not deleted.`,
        }]
      },
    },
    async execute(args) {
      const result = await deleteSession(ctx, args.sessionId, state)
      return {
        sessionId: result.sessionId,
        removed: true,
        deletedSessionIds: result.deletedSessionIds,
        cleanup: {
          projectionCacheRemoved: result.cleanup.projectionCacheRemoved,
          emptyProjectDirectoriesRemoved: result.cleanup.emptyProjectDirectoriesRemoved,
          errors: result.cleanup.errors,
        },
      }
    },
  }
}

/**
 * Build the `session_cleanup` maintenance tool. It defaults to a dry run and
 * never touches session logs or attachments still referenced by any session.
 * @param ctx - the persistence-scoped context.
 * @param state - per-activation deletion state (tombstones).
 * @returns the tool definition.
 */
function createCleanupTool(ctx, state) {
  return {
    name: 'session_cleanup',
    description: 'Clean up data left behind by deleted conversations without touching any remaining '
      + 'session log. By default this is a dry run: it reports what would be removed and changes '
      + 'nothing; set apply to true to remove it. The default sweep removes stale projection-cache '
      + 'records, workspace/archive/pin references to sessions that no longer exist, and empty '
      + 'project directories. With includeAttachments it also scans every remaining session log and '
      + 'deletes only attachment objects that no log references and that are older than graceDays '
      + '(default 7), so attachments shared with any remaining session are never removed; if a log '
      + 'cannot be read, live writes cannot be flushed, or session logs keep changing during the '
      + 'scan, no attachment object is removed. With includeRequestImages it clears derived '
      + 'request-image cache files older than the same grace period. The reference scan covers '
      + 'session logs only; attachments referenced solely by an unsent browser draft are not '
      + 'protected by it. Safe to run repeatedly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        apply: {
          type: 'boolean',
          description: 'When true, remove the reported items. Defaults to false (dry run: report only).',
        },
        includeAttachments: {
          type: 'boolean',
          description: 'Also reclaim durable attachment objects that no remaining session log references and that are older than graceDays. Defaults to false.',
        },
        includeRequestImages: {
          type: 'boolean',
          description: 'Also remove derived request-image cache files older than graceDays. They regenerate on demand; durable attachments are unaffected. Defaults to false.',
        },
        graceDays: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_GRACE_DAYS,
          description: `Minimum age in days for attachment and request-image cache files before removal. Defaults to ${DEFAULT_GRACE_DAYS}; 0 allows newly unreferenced files and should only be used while no other DSH process is writing.`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: CLEANUP_REPORT_FIELDS,
        required: Object.keys(CLEANUP_REPORT_FIELDS),
      },
      render: renderCleanupReport,
    },
    async execute(args) {
      const options = args !== null && typeof args === 'object' ? args : {}
      const graceDays = options.graceDays === undefined ? DEFAULT_GRACE_DAYS : options.graceDays
      if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > MAX_GRACE_DAYS) {
        throw new Error(`graceDays must be an integer from 0 to ${MAX_GRACE_DAYS}`)
      }
      const report = await runCleanup(ctx, {
        apply: options.apply === true,
        includeAttachments: options.includeAttachments === true,
        includeRequestImages: options.includeRequestImages === true,
        graceDays,
      })
      recordSweepOutcome(ctx, state, report)
      return cleanupToolValue(report)
    },
  }
}

/**
 * Flatten a cleanup report into the `session_cleanup` tool's output shape.
 * @param report - report from `runCleanup`.
 * @returns JSON-safe output matching {@link CLEANUP_REPORT_FIELDS}.
 */
function cleanupToolValue(report) {
  const attachments = report.attachments
  const requestImages = report.requestImages
  return {
    applied: report.applied,
    orphanProjectionCache: report.orphanProjectionCache.found.length,
    orphanProjectionCacheBytes: report.orphanProjectionCache.bytes,
    removedProjectionCache: report.orphanProjectionCache.removed.length,
    deadWorkspaceReferences: report.deadWorkspaceReferences.found.length,
    removedWorkspaceReferences: report.deadWorkspaceReferences.removed.length,
    emptyProjectDirectories: report.emptyProjectDirectories.found.length,
    removedEmptyProjectDirectories: report.emptyProjectDirectories.removed.length,
    attachmentsScanned: attachments !== undefined,
    attachmentsBlocked: attachments?.blocked === true,
    scannedLogs: attachments?.scannedLogs ?? 0,
    unreadableLogs: attachments?.unreadableLogs ?? 0,
    unreferencedAttachments: attachments?.candidates ?? 0,
    unreferencedAttachmentBytes: attachments?.candidateBytes ?? 0,
    removedAttachments: attachments?.removed ?? 0,
    removedAttachmentBytes: attachments?.removedBytes ?? 0,
    requestImagesIncluded: requestImages !== undefined,
    requestImageCandidates: requestImages?.candidates ?? 0,
    removedRequestImages: requestImages?.removed ?? 0,
    removedRequestImageBytes: requestImages?.removedBytes ?? 0,
    warnings: [...report.warnings],
  }
}

/**
 * Render the cleanup result for the model.
 * @param _args - tool arguments (unused).
 * @param value - flattened cleanup output.
 * @returns one text block.
 */
function renderCleanupReport(_args, value) {
  const lines = [value.applied ? 'Cleanup finished.' : 'Dry run — nothing was removed.']
  const cacheAction = value.applied
    ? `removed ${value.removedProjectionCache}`
    : `would remove ${value.orphanProjectionCache}`
  lines.push(`- Projection cache: ${value.orphanProjectionCache} stale record(s)`
    + `${value.orphanProjectionCacheBytes > 0 ? ` (${formatBytes(value.orphanProjectionCacheBytes)})` : ''}; ${cacheAction}.`)
  const referenceAction = value.applied
    ? `removed ${value.removedWorkspaceReferences}`
    : `would remove ${value.deadWorkspaceReferences}`
  lines.push(`- Workspace references: ${value.deadWorkspaceReferences} dead session id(s); ${referenceAction}.`)
  const directoryAction = value.applied
    ? `removed ${value.removedEmptyProjectDirectories}`
    : `would remove ${value.emptyProjectDirectories}`
  lines.push(`- Empty project directories: ${value.emptyProjectDirectories} found; ${directoryAction}.`)

  if (value.attachmentsScanned) {
    if (value.attachmentsBlocked) {
      lines.push(`- Attachments: scan incomplete or live writes not flushed; no attachment objects were removed. `
        + `${value.unreferencedAttachments} tentative unreferenced object(s) (${formatBytes(value.unreferencedAttachmentBytes)}) `
        + `across ${value.scannedLogs} log(s), ${value.unreadableLogs} unreadable.`)
    } else {
      const action = value.applied
        ? `removed ${value.removedAttachments}`
        : `would remove ${value.unreferencedAttachments}`
      const size = value.applied ? value.removedAttachmentBytes : value.unreferencedAttachmentBytes
      lines.push(`- Attachments: scanned ${value.scannedLogs} session log(s); ${action} unreferenced object(s) `
        + `(${formatBytes(size)}) older than the grace period.`)
    }
  }
  if (value.requestImagesIncluded) {
    const action = value.applied
      ? `removed ${value.removedRequestImages}`
      : `would remove ${value.requestImageCandidates}`
    lines.push(`- Request-image cache: ${value.requestImageCandidates} file(s) older than the grace period; ${action}.`)
  }
  if (value.warnings.length > 0) {
    lines.push('Warnings:')
    for (const warning of value.warnings.slice(0, 10)) lines.push(`- ${warning}`)
    if (value.warnings.length > 10) lines.push(`- … and ${value.warnings.length - 10} more`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Record and announce session ids that a sweep found dead. Clients use the
 * tombstones to hide ghost rows and drop drafts after a page refresh.
 * @param ctx - plugin context.
 * @param state - per-activation deletion state.
 * @param report - applied cleanup report.
 * @returns the dead session ids recorded.
 */
function recordSweepOutcome(ctx, state, report) {
  if (!report.applied) return []
  const gone = uniqueStrings([
    ...report.orphanProjectionCache.found,
    ...report.deadWorkspaceReferences.found,
  ])
  for (const id of gone) state.tombstones.add(id)
  if (gone.length > 0) announceRemoved(ctx, gone, state)
  return gone
}

/**
 * Delayed startup sweep: stale metadata and empty directories only. It never
 * scans or deletes attachments.
 * @param ctx - persistence-scoped context.
 * @param state - per-activation deletion state.
 * @returns the cleanup report.
 */
async function startupCleanup(ctx, state) {
  const report = await runCleanup(ctx, {
    apply: true,
    includeAttachments: false,
    includeRequestImages: false,
  })
  recordSweepOutcome(ctx, state, report)
  const parts = []
  if (report.orphanProjectionCache.removed.length > 0) {
    parts.push(`${report.orphanProjectionCache.removed.length} projection-cache record(s)`)
  }
  if (report.deadWorkspaceReferences.removed.length > 0) {
    parts.push(`${report.deadWorkspaceReferences.removed.length} dead workspace reference(s)`)
  }
  if (report.emptyProjectDirectories.removed.length > 0) {
    parts.push(`${report.emptyProjectDirectories.removed.length} empty project director${report.emptyProjectDirectories.removed.length === 1 ? 'y' : 'ies'}`)
  }
  if (parts.length > 0) console.info(`session-deleter: startup cleanup removed ${parts.join(', ')}.`)
  for (const warning of report.warnings) console.warn(`session-deleter: startup cleanup: ${warning}`)
  return report
}

/**
 * Clean up after a deletion the registry announced, including partial-success
 * paths from our own calls and deletions performed by other callers.
 * @param ctx - plugin context.
 * @param state - per-activation deletion state.
 * @param sessionIds - members confirmed gone.
 */
async function handleRegistryDeletion(ctx, state, sessionIds) {
  for (const id of sessionIds) state.tombstones.add(id)
  // Announce even when the registry's caller reports a partial failure:
  // clients must drop the rows that are already gone.
  announceRemoved(ctx, sessionIds, state)
  scheduleDeferredCacheCleanup(ctx, sessionIds, state)
  try {
    const cleanup = await cleanupDeletedArtifacts(ctx, sessionIds)
    for (const warning of cleanup.warnings) {
      console.warn(`session-deleter: cleanup after deletion: ${warning}`)
    }
  } catch (error) {
    console.warn('session-deleter: cleanup after registry deletion failed:', error)
  }
}

/**
 * Render a byte count.
 * @param bytes - byte count.
 * @returns readable text.
 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(Number.isFinite(bytes) ? bytes : 0))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/**
 * Deduplicate string ids while preserving order.
 * @param ids - candidate ids.
 * @returns unique ids.
 */
function uniqueStrings(ids) {
  return [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))]
}

/**
 * The single deletion operation shared by the tool and the route.
 * @param ctx - context providing `sessionPersistence` and the optional live registries.
 * @param rawSessionId - the id the caller asked to delete.
 * @param state - optional per-activation deletion state (tombstones).
 * @returns the deleted session id and every deleted member, root first.
 * @throws {DeleteError} with a stable code for every refusal.
 */
async function deleteSession(ctx, rawSessionId, state = undefined) {
  const sessionId = normalizeSessionId(rawSessionId)
  const registry = ctx.get('workspaceRegistry')

  if (registry !== undefined && typeof registry.deleteSession === 'function') {
    try {
      const deleted = await registry.deleteSession(sessionId)
      const deletedSessionIds = deletionIds(deleted, sessionId)
      const cleanup = await cleanupAfterDeletion(ctx, state, deletedSessionIds)
      announceRemoved(ctx, deletedSessionIds, state)
      return { sessionId, removed: true, deletedSessionIds, cleanup }
    } catch (error) {
      if (!isLocalLiveRecovery(ctx, sessionId, error)) throw mapRegistryError(error, sessionId)
      // A session live in this process cannot be released by its Web owner in
      // DSH 0.4.0-rc.1. Fall through to the file-level removal 1.0.0 used.
    }
  }

  const result = await deleteLiveSession(ctx, sessionId, state)
  return { sessionId, removed: true, deletedSessionIds: result.deletedSessionIds, cleanup: result.cleanup }
}

/**
 * Clean derived records for deleted members and remember them as tombstones.
 * A cleanup failure never turns a completed deletion into a failure: the
 * startup sweep catches whatever was left behind.
 * @param ctx - plugin context.
 * @param state - per-activation deletion state, when installed.
 * @param sessionIds - removed session ids.
 * @returns the cleanup summary for the tool and route.
 */
async function cleanupAfterDeletion(ctx, state, sessionIds) {
  if (state !== undefined) {
    for (const id of sessionIds) state.tombstones.add(id)
  }
  // The projection cache may write once more when a released Agent disposes;
  // a delayed pass catches that write, and the startup sweep is the final
  // backstop for anything later.
  scheduleDeferredCacheCleanup(ctx, sessionIds, state)
  try {
    const cleanup = await cleanupDeletedArtifacts(ctx, sessionIds)
    return {
      projectionCacheRemoved: cleanup.projectionCacheRemoved,
      emptyProjectDirectoriesRemoved: cleanup.emptyProjectDirectoriesRemoved,
      errors: cleanup.warnings,
    }
  } catch (error) {
    console.warn('session-deleter: cleanup after deletion failed:', error)
    return {
      projectionCacheRemoved: 0,
      emptyProjectDirectoriesRemoved: 0,
      errors: [describe(error)],
    }
  }
}

/**
 * Tell listeners (notably the SQLite search index) that sessions vanished
 * outside the persistence backend's own deletion path.
 * @param ctx - plugin context.
 * @param sessionIds - removed member ids.
 */
function notifySearchFlush(ctx, sessionIds) {
  if (sessionIds.length === 0) return
  try {
    ctx.emit('session-persistence/flush', sessionIds)
  } catch (error) {
    console.warn('session-deleter: could not notify search listeners of the deletion:', error)
  }
}

/**
 * Re-run derived-cache cleanup after a live Agent has had a chance to dispose
 * and rewrite its projection record. Best-effort and unreferenced.
 * @param ctx - plugin context.
 * @param sessionIds - removed member ids.
 * @param state - per-activation deletion state, when installed.
 */
function scheduleDeferredCacheCleanup(ctx, sessionIds, state = undefined) {
  if (sessionIds.length === 0) return
  let ids = sessionIds
  if (state?.deferredPending instanceof Set) {
    ids = sessionIds.filter((id) => !state.deferredPending.has(id))
    if (ids.length === 0) return
    for (const id of ids) state.deferredPending.add(id)
  }
  const timer = setTimeout(() => {
    if (state?.deferredPending instanceof Set) {
      for (const id of ids) state.deferredPending.delete(id)
    }
    state?.deferredTimers?.delete(timer)
    const targets = state?.tombstones instanceof Set
      ? ids.filter((id) => state.tombstones.has(id))
      : ids
    if (targets.length === 0) return
    void cleanupDeletedArtifacts(ctx, targets).catch((error) => {
      console.warn('session-deleter: deferred projection-cache cleanup failed:', error)
    })
  }, DEFERRED_CACHE_CLEANUP_MS)
  timer.unref?.()
  state?.deferredTimers?.add(timer)
}

/**
 * Finish a file-level fallback deletion: clean derived records, notify the
 * search index, clear registry references, and announce the removed rows.
 * Every step is best-effort; cleanupAfterDeletion already scheduled the
 * delayed cache pass.
 * @param ctx - plugin context.
 * @param state - per-activation deletion state.
 * @param sessionIds - members whose directories are gone, root first.
 * @returns the cleanup summary.
 */
async function finishFallbackDeletion(ctx, state, sessionIds) {
  const cleanup = await cleanupAfterDeletion(ctx, state, sessionIds)
  notifySearchFlush(ctx, sessionIds)
  await cleanRegistryReferences(ctx, sessionIds)
  announceRemoved(ctx, sessionIds, state)
  return cleanup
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
 * @param state - per-activation deletion state, when installed.
 */
function announceRemoved(ctx, sessionIds, state = undefined) {
  for (const sessionId of sessionIds) {
    if (state?.announced instanceof Set && state.announced.has(sessionId)) continue
    try {
      ctx.emit('api-session/removed', sessionId)
      state?.announced?.add(sessionId)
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
 * @param state - per-activation deletion state.
 * @returns every member id whose stored history is now gone (root first) and
 *   the derived-record cleanup summary.
 */
async function deleteLiveSession(ctx, sessionId, state) {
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
  const removed = new Set()
  let failure
  for (const id of [...sessionIds].reverse()) {
    const directory = await locateSessionDirectory(root, headers.get(id)?.cwd, id)
    if (directory === undefined) {
      if (id === sessionId) {
        if (isLiveSession(ctx, sessionId)) {
          // A live-only session may have no stored directory yet; its in-memory
          // history is still discarded by the open Client and its next restart.
          removed.add(id)
          continue
        }
        if (removed.size === 0) {
          throw new DeleteError('session-not-found', `session '${sessionId}' has no directory under the configured store`)
        }
        failure = new Error(`session '${sessionId}' has no directory under the configured store`)
        break
      }
      // A descendant whose directory is already gone still needs its derived
      // records and stale references cleaned, and its row announced.
      removed.add(id)
      continue
    }
    try {
      await fsp.rm(directory, { recursive: true, maxRetries: 2 })
      removed.add(id)
      await pruneEmptyProjectDirectory(root, directory)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        removed.add(id)
        continue
      }
      failure = error
      break
    }
  }

  const removedIds = sessionIds.filter((id) => removed.has(id))
  if (failure !== undefined) {
    if (removedIds.length > 0) await finishFallbackDeletion(ctx, state, removedIds)
    const remainingSessionIds = sessionIds.filter((id) => !removed.has(id))
    throw new DeleteError(
      'delete-failed',
      `deleting session '${sessionId}' failed; session(s) ${remainingSessionIds.join(', ')} still exist: ${describe(failure)}`,
      { sessionId, remainingSessionIds, deletedSessionIds: removedIds },
    )
  }
  if (!removed.has(sessionId) && !isLiveSession(ctx, sessionId)) {
    if (removedIds.length === 0) {
      throw new DeleteError('session-not-found', `session '${sessionId}' has no directory under the configured store`)
    }
    await finishFallbackDeletion(ctx, state, removedIds)
    throw new DeleteError(
      'delete-failed',
      `deleting session '${sessionId}' failed; the root session still exists`,
      { sessionId, remainingSessionIds: [sessionId], deletedSessionIds: removedIds },
    )
  }

  const cleanup = await finishFallbackDeletion(ctx, state, removedIds)
  return { deletedSessionIds: removedIds, cleanup }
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
  const root = sessionsRoot(ctx)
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
 * Serve the Client-facing routes: deletion and tombstones.
 * @param ctx - persistence-scoped context.
 * @param request - Node request.
 * @param response - Node response.
 * @param state - per-activation deletion state.
 */
async function serve(ctx, request, response, state) {
  try {
    const url = new URL(request.url ?? '/', 'http://session-deleter.invalid')
    if (url.pathname === TOMBSTONES_PATH) {
      if (request.method !== 'GET') {
        response.setHeader('allow', 'GET')
        send(response, 405, { ok: false, code: 'method-not-allowed', message: 'GET only' })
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
      send(response, 200, { ok: true, sessionIds: [...state.tombstones] })
      return
    }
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

    const result = await deleteSession(ctx, body?.sessionId, state)
    send(response, 200, {
      ok: true,
      sessionId: result.sessionId,
      removed: true,
      deletedSessionIds: result.deletedSessionIds,
      cleanup: result.cleanup,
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
    console.warn('session-deleter: request failed:', error)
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
