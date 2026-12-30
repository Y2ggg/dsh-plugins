/**
 * Cleanup routines shared by deletion, the startup sweep, and the
 * `session_cleanup` tool.
 *
 * Everything here is best-effort and idempotent: a failure is reported, never
 * rolled back. Irreversible removal is limited to derived records (the
 * projection cache, empty project directories), stale workspace references to
 * sessions that no longer exist, and attachment objects that no remaining
 * session log references. Session logs themselves are never touched here.
 *
 * @module @william-yang/dsh-session-deleter/cleanup
 */
import { createReadStream, promises as fsp } from 'node:fs'
import { createZstdDecompress } from 'node:zlib'
import { join } from 'node:path'
import {
  attachmentStoreRoot,
  encodeSegment,
  findEmptyProjectDirectories,
  projectionCacheDir,
  requestImagesDir,
  SESSION_LOG_FILE,
  sessionsRoot,
  workspaceRecordFile,
} from './paths.js'

const DAY_MS = 86_400_000
const DEFAULT_GRACE_DAYS = 7
const MAX_GRACE_DAYS = 3_650
const DIGEST_NAME = /^[0-9a-f]{64}$/
const HEX_DIGEST = /[0-9a-f]{64}/g
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
/** Extra inventory passes allowed while session logs settle during attachment GC. */
const ATTACHMENT_STABILITY_RECHECKS = 3

/**
 * Render an unknown failure as one line.
 * @param error - anything thrown.
 * @returns the message.
 */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Validate the attachment grace period.
 * @param value - user-supplied days, or `undefined` for the default.
 * @returns a whole number of days.
 */
export function normalizeGraceDays(value) {
  if (value === undefined) return DEFAULT_GRACE_DAYS
  if (!Number.isInteger(value) || value < 0 || value > MAX_GRACE_DAYS) {
    throw new Error(`graceDays must be an integer from 0 to ${MAX_GRACE_DAYS}`)
  }
  return value
}

/**
 * Map a projection-cache file name back to its session id. The cache stores one
 * record per session plus optional backup copies.
 * @param name - directory entry name.
 * @returns the session id, or `undefined` for unrelated entries.
 */
function projectionRecordId(name) {
  if (name.endsWith('.json')) return name.slice(0, -'.json'.length)
  const marker = name.lastIndexOf('.json.bak.')
  if (marker > 0) return name.slice(0, marker)
  return undefined
}

/**
 * Remove projection-cache records for the given sessions. Only files in the
 * composed projection-cache directory whose names match an exact session id are
 * touched.
 * @param ctx - plugin context with optional config editor.
 * @param sessionIds - session ids whose derived records should go.
 * @returns found/removed ids, reclaimed bytes, and warnings.
 */
export async function removeProjectionCache(ctx, sessionIds) {
  const ids = new Set((Array.isArray(sessionIds) ? sessionIds : []).filter((id) => typeof id === 'string' && id !== ''))
  const result = { found: [], removed: [], bytes: 0, warnings: [] }
  if (ids.size === 0) return result

  const directory = projectionCacheDir(ctx)
  let names
  try {
    names = await fsp.readdir(directory)
  } catch (error) {
    if (error?.code !== 'ENOENT') result.warnings.push(`cannot read projection cache ${directory}: ${describe(error)}`)
    return result
  }

  const records = new Map()
  for (const name of names) {
    const id = projectionRecordId(name)
    if (id === undefined || !ids.has(id)) continue
    const path = join(directory, name)
    let info
    try {
      info = await fsp.lstat(path)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    if (!records.has(id)) records.set(id, [])
    records.get(id).push({ path, size: info.size })
  }

  for (const [id, entries] of records) {
    result.found.push(id)
    let complete = true
    for (const entry of entries) {
      try {
        await fsp.unlink(entry.path)
        result.bytes += entry.size
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          complete = false
          result.warnings.push(`cannot remove projection-cache record ${entry.path}: ${describe(error)}`)
        }
      }
    }
    if (complete) result.removed.push(id)
  }
  return result
}

/**
 * Remove empty project directories under the configured session store.
 * @param ctx - plugin context with optional config editor.
 * @returns found/removed directory paths and warnings.
 */
export async function removeEmptyProjectDirectories(ctx) {
  const root = sessionsRoot(ctx)
  const found = await findEmptyProjectDirectories(root)
  const result = { found, removed: [], warnings: [] }
  for (const directory of found) {
    try {
      await fsp.rmdir(directory)
      result.removed.push(directory)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') {
        result.warnings.push(`cannot remove empty project directory ${directory}: ${describe(error)}`)
      }
    }
  }
  return result
}

/**
 * Clean up derived records and empty directories after sessions were deleted.
 * @param ctx - plugin context with optional config editor.
 * @param sessionIds - removed session ids.
 * @returns counts for the deletion report.
 */
export async function cleanupDeletedArtifacts(ctx, sessionIds) {
  const cache = await removeProjectionCache(ctx, sessionIds)
  const directories = await removeEmptyProjectDirectories(ctx)
  return {
    projectionCacheRemoved: cache.removed.length,
    projectionCacheBytes: cache.bytes,
    emptyProjectDirectoriesRemoved: directories.removed.length,
    warnings: [...cache.warnings, ...directories.warnings],
  }
}

/**
 * List the session-directory segments that still exist under the store, plus
 * any places that could not be read. A session with a corrupt or unreadable
 * log still keeps its cache record because its directory segment is present.
 * @param root - session store root.
 * @returns known directory segments and readability problems.
 */
async function scanSessionStore(root) {
  const segments = new Set()
  const problems = []
  let info
  try {
    info = await fsp.stat(root)
  } catch (error) {
    problems.push(`session store is unavailable: ${describe(error)}`)
    return { segments, problems }
  }
  if (!info.isDirectory()) {
    problems.push(`session store root is not a directory: ${root}`)
    return { segments, problems }
  }
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch (error) {
    problems.push(`cannot read session store ${root}: ${describe(error)}`)
    return { segments, problems }
  }
  for (const project of projects) {
    if (!project.isDirectory() || project.name.includes('~deleting-')) continue
    const projectPath = join(root, project.name)
    let sessions
    try {
      sessions = await fsp.readdir(projectPath, { withFileTypes: true })
    } catch (error) {
      problems.push(`cannot read project directory ${projectPath}: ${describe(error)}`)
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory() || session.name.includes('~deleting-')) continue
      segments.add(session.name)
    }
  }
  return { segments, problems }
}

/**
 * Collect every session id that must survive cleanup: stored sessions, live
 * sessions, and session directories the store has not listed. Readability
 * problems are returned so callers can decline to classify orphans.
 * @param ctx - context providing `sessionPersistence` and optional live services.
 * @param root - session store root.
 * @returns an aliveness predicate plus scan problems.
 */
async function collectAliveSessions(ctx, root) {
  const stored = new Set()
  let snapshots
  try {
    snapshots = await ctx.sessionPersistence.list()
  } catch (error) {
    throw new Error(`cannot list stored sessions: ${describe(error)}`)
  }
  if (Array.isArray(snapshots)) {
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id
      if (typeof id === 'string' && id !== '') stored.add(id)
    }
  }
  try {
    for (const session of ctx.get('sessions')?.list?.() ?? []) {
      const id = session?.header?.id ?? session?.id
      if (typeof id === 'string' && id !== '') stored.add(id)
    }
  } catch {
    // Live headers are additive; the stored list still describes the store.
  }
  try {
    for (const agent of ctx.get('agents')?.list?.() ?? []) {
      const id = agent?.id ?? agent?.sessionId ?? agent?.header?.id
      if (typeof id === 'string' && id !== '') stored.add(id)
    }
  } catch {
    // An absent or failing live registry cannot prove liveness.
  }
  const store = await scanSessionStore(root)
  return {
    isAlive: (id) => stored.has(id) || store.segments.has(encodeSegment(id)),
    problems: store.problems,
  }
}

/**
 * Re-check one candidate immediately before it is classified as dead. A
 * session created after the initial aliveness snapshot must not lose its
 * cache record or workspace membership.
 * @param ctx - plugin context.
 * @param id - candidate session id.
 * @returns whether the session is still absent from the store and live registries.
 */
async function stillAbsent(ctx, id) {
  try {
    if (ctx.get('sessions')?.get?.(id) !== undefined) return false
    if (ctx.get('agents')?.get?.(id) !== undefined) return false
  } catch {
    return false
  }
  const persistence = ctx.sessionPersistence ?? ctx.get?.('sessionPersistence')
  if (typeof persistence?.stat === 'function') {
    try {
      if (await persistence.stat(id) !== undefined) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * Remove stale projection-cache records.
 * @param ctx - plugin context.
 * @param isAlive - keeps ids that still have a session.
 * @param apply - remove when true, only report when false.
 * @param warnings - shared warning sink.
 * @returns found/removed ids and bytes.
 */
async function sweepProjectionCache(ctx, isAlive, apply, warnings) {
  const report = { found: [], removed: [], bytes: 0 }
  const directory = projectionCacheDir(ctx)
  let names
  try {
    names = await fsp.readdir(directory)
  } catch (error) {
    if (error?.code !== 'ENOENT') warnings.push(`cannot read projection cache ${directory}: ${describe(error)}`)
    return report
  }

  const records = new Map()
  for (const name of names) {
    const id = projectionRecordId(name)
    if (id === undefined || isAlive(id)) continue
    const path = join(directory, name)
    let info
    try {
      info = await fsp.lstat(path)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    if (!records.has(id)) records.set(id, [])
    records.get(id).push({ path, size: info.size })
  }

  for (const [id, entries] of records) {
    if (apply && !(await stillAbsent(ctx, id))) continue
    report.found.push(id)
    let complete = true
    for (const entry of entries) {
      report.bytes += entry.size
      if (!apply) continue
      try {
        await fsp.unlink(entry.path)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          complete = false
          warnings.push(`cannot remove stale projection-cache record ${entry.path}: ${describe(error)}`)
        }
      }
    }
    if (apply && complete) report.removed.push(id)
  }
  return report
}

/**
 * Remove or report empty project directories.
 * @param ctx - plugin context.
 * @param apply - remove when true, only report when false.
 * @param warnings - shared warning sink.
 * @returns found/removed directory paths.
 */
async function sweepEmptyProjectDirectories(ctx, apply, warnings) {
  const root = sessionsRoot(ctx)
  const found = await findEmptyProjectDirectories(root)
  const removed = []
  if (apply) {
    for (const directory of found) {
      try {
        await fsp.rmdir(directory)
        removed.push(directory)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') {
          warnings.push(`cannot remove empty project directory ${directory}: ${describe(error)}`)
        }
      }
    }
  }
  return { found, removed }
}

/**
 * Read session ids referenced by the workspace unit's raw JSON record. The
 * registry's entity getters hide ids it has not indexed, so dead membership
 * entries can only be discovered from the durable record. This reader never
 * writes the file; cleanup goes through registry methods.
 * @param ctx - plugin context.
 * @returns parsed reference sets, or a problem description.
 */
async function readRawWorkspaceRefs(ctx) {
  const file = workspaceRecordFile(ctx)
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true }
    return { problem: `cannot read workspace record ${file}: ${describe(error)}` }
  }

  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { problem: `workspace record ${file} is not valid JSON: ${describe(error)}` }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { problem: `workspace record ${file} has an unsupported shape` }
  }
  const tables = raw.tables
  if (tables === null || typeof tables !== 'object' || Array.isArray(tables)) {
    return { problem: `workspace record ${file} has no storage tables` }
  }
  const workspaces = tables.workspaces
  if (workspaces === null || typeof workspaces !== 'object' || Array.isArray(workspaces)) {
    return { problem: `workspace record ${file} has no workspace table` }
  }

  const workspaceRefs = new Map()
  for (const [workspaceId, record] of Object.entries(workspaces)) {
    if (record === null || typeof record !== 'object' || Array.isArray(record) || !Array.isArray(record.sessionIds)) {
      return { problem: `workspace record ${file} has a malformed workspace entry (${workspaceId})` }
    }
    for (const id of record.sessionIds) {
      if (typeof id !== 'string' || id === '') {
        return { problem: `workspace record ${file} has a malformed session id in workspace ${workspaceId}` }
      }
      if (!workspaceRefs.has(id)) workspaceRefs.set(id, [])
      workspaceRefs.get(id).push(workspaceId)
    }
  }

  const globalRecord = raw.global
  if (globalRecord !== undefined && globalRecord !== null && (typeof globalRecord !== 'object' || Array.isArray(globalRecord))) {
    return { problem: `workspace record ${file} has a malformed global section` }
  }
  const archived = globalRecord?.archivedSessionIds
  if (archived !== undefined && (!Array.isArray(archived) || !archived.every((id) => typeof id === 'string' && id !== ''))) {
    return { problem: `workspace record ${file} has a malformed archivedSessionIds list` }
  }
  const pinned = globalRecord?.pinnedSessionIds
  if (pinned !== undefined && (!Array.isArray(pinned) || !pinned.every((id) => typeof id === 'string' && id !== ''))) {
    return { problem: `workspace record ${file} has a malformed pinnedSessionIds list` }
  }
  return {
    workspaceRefs,
    archived: new Set(archived ?? []),
    pinned: new Set(pinned ?? []),
  }
}

/**
 * Read one registry getter as a string set.
 * @param getter - function returning the ids, or a value.
 * @param warnings - shared warning sink.
 * @param label - diagnostic label.
 * @returns the ids.
 */
function readRegistryIdSet(getter, warnings, label) {
  const ids = new Set()
  try {
    const value = typeof getter === 'function' ? getter.call(undefined) : getter
    if (Array.isArray(value)) {
      for (const id of value) if (typeof id === 'string' && id !== '') ids.add(id)
    }
  } catch (error) {
    warnings.push(`cannot read ${label} from the workspace registry: ${describe(error)}`)
  }
  return ids
}

/**
 * Report or clear workspace, archive, and pin references to sessions that no
 * longer exist. All writes go through the public registry methods; the raw
 * record is only read.
 * @param ctx - plugin context.
 * @param isAlive - keeps ids that still have a session.
 * @param apply - remove when true, only report when false.
 * @param warnings - shared warning sink.
 * @returns found/removed ids and category membership.
 */
async function cleanupWorkspaceReferences(ctx, isAlive, apply, warnings) {
  const report = { found: [], removed: [], workspaceIds: [], archivedIds: [], pinnedIds: [] }
  const raw = await readRawWorkspaceRefs(ctx)
  if (raw.problem !== undefined) {
    warnings.push(raw.problem)
    return report
  }

  const registry = ctx.get('workspaceRegistry')
  const workspaceRefs = raw.workspaceRefs ?? new Map()
  const archived = new Set(raw.archived ?? [])
  const pinned = new Set(raw.pinned ?? [])
  let archivedKnown = new Set(archived)
  let pinnedKnown = new Set(pinned)
  if (registry !== undefined) {
    archivedKnown = readRegistryIdSet(registry.archivedSessionIds, warnings, 'archived session ids')
    pinnedKnown = readRegistryIdSet(registry.pinnedSessionIds, warnings, 'pinned session ids')
    for (const id of archivedKnown) archived.add(id)
    for (const id of pinnedKnown) pinned.add(id)
  }

  const candidates = new Set([...workspaceRefs.keys(), ...archived, ...pinned])
  let dead = [...candidates].filter((id) => !isAlive(id))
  if (apply) {
    const verified = []
    for (const id of dead) {
      if (await stillAbsent(ctx, id)) verified.push(id)
    }
    dead = verified
  }
  report.found = dead
  report.workspaceIds = dead.filter((id) => workspaceRefs.has(id))
  report.archivedIds = dead.filter((id) => archived.has(id))
  report.pinnedIds = dead.filter((id) => pinned.has(id))
  if (dead.length === 0 || !apply) return report
  if (registry === undefined) {
    warnings.push(`workspace registry is unavailable; left ${dead.length} dead reference(s) untouched`)
    return report
  }

  let workspaces = []
  try {
    workspaces = registry.list?.() ?? []
  } catch (error) {
    warnings.push(`cannot list workspaces: ${describe(error)}`)
  }

  const cleaned = []
  for (const id of dead) {
    let complete = true
    const expected = workspaceRefs.get(id)?.length ?? 0
    let detached = 0
    for (const workspace of workspaces) {
      let accounts = true
      try {
        accounts = typeof workspace.accounts === 'function' ? workspace.accounts(id) : true
      } catch {
        accounts = true
      }
      if (!accounts) continue
      if (typeof workspace.detachSession !== 'function') {
        warnings.push(`workspace ${workspace?.id ?? '?'} cannot detach session ${id}`)
        complete = false
        continue
      }
      try {
        await workspace.detachSession(id)
        detached += 1
        let still = false
        try {
          still = typeof workspace.accounts === 'function' ? workspace.accounts(id) : false
        } catch {
          still = false
        }
        if (still) {
          complete = false
          warnings.push(`workspace ${workspace?.id ?? '?'} still accounts session ${id}`)
        }
      } catch (error) {
        complete = false
        warnings.push(`cannot detach session ${id} from a workspace: ${describe(error)}`)
      }
    }
    if (expected > 0 && detached === 0) {
      complete = false
      warnings.push(`workspace reference for session ${id} could not be cleared`)
    }

    if (archived.has(id)) {
      if (typeof registry.unarchiveSession !== 'function') {
        complete = false
        warnings.push('workspace registry cannot unarchive sessions')
      } else {
        try {
          await registry.unarchiveSession(id)
        } catch (error) {
          complete = false
          warnings.push(`cannot unarchive session ${id}: ${describe(error)}`)
        }
      }
    }
    if (pinned.has(id)) {
      if (typeof registry.unpinSession !== 'function') {
        complete = false
        warnings.push('workspace registry cannot unpin sessions')
      } else {
        try {
          await registry.unpinSession(id)
        } catch (error) {
          complete = false
          warnings.push(`cannot unpin session ${id}: ${describe(error)}`)
        }
      }
    }
    if (complete) cleaned.push(id)
  }

  const archivedAfter = registry === undefined
    ? new Set()
    : readRegistryIdSet(registry.archivedSessionIds, warnings, 'archived session ids')
  const pinnedAfter = registry === undefined
    ? new Set()
    : readRegistryIdSet(registry.pinnedSessionIds, warnings, 'pinned session ids')
  report.removed = cleaned.filter((id) => !archivedAfter.has(id) && !pinnedAfter.has(id))
  if (report.removed.length < report.found.length) {
    const left = report.found.length - report.removed.length
    warnings.push(`${left} dead workspace reference(s) could not be confirmed as cleared`)
  }
  return report
}

/**
 * List every canonical session log file, collecting readability problems
 * instead of silently skipping them. Attachment GC must not mistake an
 * unreadable directory for a missing reference.
 * @param root - session store root.
 * @returns canonical logs with their stat identity, and problems.
 */
async function collectSessionLogsStrict(root) {
  const logs = []
  const problems = []
  let info
  try {
    info = await fsp.stat(root)
  } catch (error) {
    problems.push(`session store unavailable: ${describe(error)}`)
    return { logs, problems }
  }
  if (!info.isDirectory()) {
    problems.push(`session store root is not a directory: ${root}`)
    return { logs, problems }
  }
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch (error) {
    problems.push(`cannot read session store ${root}: ${describe(error)}`)
    return { logs, problems }
  }
  for (const project of projects) {
    if (!project.isDirectory() || project.name.includes('~deleting-')) continue
    const projectPath = join(root, project.name)
    let sessions
    try {
      sessions = await fsp.readdir(projectPath, { withFileTypes: true })
    } catch (error) {
      problems.push(`cannot read project directory ${projectPath}: ${describe(error)}`)
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory() || session.name.includes('~deleting-')) continue
      const sessionPath = join(projectPath, session.name)
      let entries
      try {
        entries = await fsp.readdir(sessionPath, { withFileTypes: true })
      } catch (error) {
        problems.push(`cannot read session directory ${sessionPath}: ${describe(error)}`)
        continue
      }
      for (const entry of entries) {
        if (entry.name === 'session.lock') continue
        const logPath = join(sessionPath, entry.name)
        if (!SESSION_LOG_FILE.test(entry.name)) {
          // A temporary write, migration file, symlink, or future artifact
          // could hold references; refuse to guess what can be deleted.
          problems.push(`unexpected session artifact ${logPath}`)
          continue
        }
        if (!entry.isFile()) {
          problems.push(`unexpected session log entry ${logPath}`)
          continue
        }
        let stat
        try {
          stat = await fsp.lstat(logPath)
        } catch (error) {
          problems.push(`cannot stat session log ${logPath}: ${describe(error)}`)
          continue
        }
        if (!stat.isFile()) {
          problems.push(`unexpected session log entry ${logPath}`)
          continue
        }
        logs.push({ path: logPath, size: stat.size, mtimeMs: stat.mtimeMs })
      }
    }
  }
  return { logs, problems }
}

/**
 * A compact identity for the log inventory, used to detect writes or new
 * sessions appearing while the attachment reference scan runs.
 * @param store - result from `collectSessionLogsStrict`.
 * @returns comparable inventory signature.
 */
function logInventorySignature(store) {
  const logs = store.logs
    .map((log) => `${log.path}\t${log.size}\t${log.mtimeMs}`)
    .sort()
    .join('\n')
  const problems = [...store.problems].sort().join('\n')
  return `${logs}\n#problems\n${problems}`
}

/**
 * Detect a Zstandard stream by its magic bytes, so a mislabeled generation is
 * still decoded rather than scanned as compressed bytes.
 * @param file - log path.
 * @returns whether the file starts with the Zstandard frame magic.
 */
async function looksZstd(file) {
  const handle = await fsp.open(file, 'r')
  try {
    const header = Buffer.alloc(4)
    const { bytesRead } = await handle.read(header, 0, 4, 0)
    return bytesRead === 4 && header.equals(ZSTD_MAGIC)
  } finally {
    await handle.close()
  }
}

/**
 * Stream one session log and collect every 64-character lowercase hex token
 * it contains. Collecting bare digests (in addition to `sha256:` ids) keeps
 * generic file-object references and any future reference spelling safe: an
 * over-collected digest only retains an object, never deletes one.
 * @param file - log path.
 * @param refs - digest set to fill.
 */
async function collectLogDigests(file, refs) {
  const compressed = await looksZstd(file)
  await new Promise((resolve, reject) => {
    const source = createReadStream(file)
    let stream = source
    let decompressor
    let tail = ''
    let lineTail = ''
    let invalidLines = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      source.destroy()
      decompressor?.destroy()
      reject(error)
    }
    const checkLine = (line) => {
      const trimmed = line.trim()
      if (trimmed === '') return
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) invalidLines += 1
    }
    source.on('error', fail)
    if (compressed) {
      decompressor = createZstdDecompress()
      decompressor.on('error', fail)
      stream = source.pipe(decompressor)
    }
    stream.on('data', (chunk) => {
      if (settled) return
      const piece = chunk.toString('latin1')
      const text = tail + piece
      for (const match of text.matchAll(HEX_DIGEST)) refs.add(match[0])
      tail = text.slice(-63)
      const lines = (lineTail + piece).split('\n')
      lineTail = lines.pop() ?? ''
      for (const line of lines) checkLine(line)
    })
    stream.on('end', () => {
      if (settled) return
      settled = true
      checkLine(lineTail)
      if (invalidLines > 0) {
        reject(new Error(`contains ${invalidLines} line(s) that are not JSON object records`))
        return
      }
      resolve()
    })
    stream.on('error', fail)
  })
}

/**
 * Enumerate durable attachment entries. Image objects live under
 * `objects/<prefix>/<digest>`, generic file objects under
 * `file-objects/<prefix>/<digest>`, and file reference paths (hard links)
 * under `files/<prefix>/<digest>/<name>`.
 * @param ctx - plugin context.
 * @param warnings - shared warning sink.
 * @returns entries plus digests whose groups must not be removed.
 */
async function enumerateAttachmentEntries(ctx, warnings) {
  const entries = []
  const blockedDigests = new Set()
  const root = attachmentStoreRoot(ctx)

  const listDirectory = async (directory, label) => {
    try {
      return await fsp.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') warnings.push(`cannot read ${label} ${directory}: ${describe(error)}`)
      return undefined
    }
  }

  const readObjects = async (base, kind) => {
    const prefixes = await listDirectory(base, 'attachment objects')
    if (prefixes === undefined) return
    for (const prefix of prefixes) {
      if (!prefix.isDirectory()) continue
      const prefixDir = join(base, prefix.name)
      const files = await listDirectory(prefixDir, 'attachment objects')
      if (files === undefined) continue
      for (const file of files) {
        if (!file.isFile()) continue
        const digest = file.name
        const path = join(prefixDir, digest)
        if (!DIGEST_NAME.test(digest) || digest.slice(0, 2) !== prefix.name) {
          warnings.push(`ignored unexpected attachment entry ${path}`)
          continue
        }
        let info
        try {
          info = await fsp.lstat(path)
        } catch (error) {
          blockedDigests.add(digest)
          warnings.push(`cannot inspect attachment object ${path}: ${describe(error)}`)
          continue
        }
        if (!info.isFile()) {
          blockedDigests.add(digest)
          warnings.push(`ignored non-file attachment object ${path}`)
          continue
        }
        entries.push({
          kind,
          digest,
          path,
          size: info.size,
          mtimeMs: info.mtimeMs,
          ino: `${info.dev}:${info.ino}`,
          prefixDir,
          digestDir: undefined,
        })
      }
    }
  }

  await readObjects(join(root, 'objects'), 'object')
  await readObjects(join(root, 'file-objects'), 'fileObject')

  const filesBase = join(root, 'files')
  const prefixes = await listDirectory(filesBase, 'attachment file references')
  if (prefixes !== undefined) {
    for (const prefix of prefixes) {
      if (!prefix.isDirectory()) continue
      const prefixDir = join(filesBase, prefix.name)
      const digests = await listDirectory(prefixDir, 'attachment file references')
      if (digests === undefined) continue
      for (const digestEntry of digests) {
        if (!digestEntry.isDirectory()) continue
        const digest = digestEntry.name
        const digestDir = join(prefixDir, digest)
        if (!DIGEST_NAME.test(digest) || digest.slice(0, 2) !== prefix.name) {
          warnings.push(`ignored unexpected attachment file directory ${digestDir}`)
          continue
        }
        const files = await listDirectory(digestDir, 'attachment file references')
        if (files === undefined) {
          blockedDigests.add(digest)
          continue
        }
        for (const file of files) {
          const path = join(digestDir, file.name)
          if (!file.isFile()) {
            blockedDigests.add(digest)
            warnings.push(`ignored non-file attachment reference ${path}`)
            continue
          }
          let info
          try {
            info = await fsp.lstat(path)
          } catch (error) {
            blockedDigests.add(digest)
            warnings.push(`cannot inspect attachment reference ${path}: ${describe(error)}`)
            continue
          }
          if (!info.isFile()) {
            blockedDigests.add(digest)
            continue
          }
          entries.push({
            kind: 'fileRef',
            digest,
            path,
            size: info.size,
            mtimeMs: info.mtimeMs,
            ino: `${info.dev}:${info.ino}`,
            prefixDir,
            digestDir,
          })
        }
      }
    }
  }

  return { entries, blockedDigests }
}

/**
 * Sum the distinct inodes held by one digest group. File reference paths are
 * hard links to their canonical object, so counting inodes avoids reporting
 * the same bytes twice.
 * @param group - digest group.
 * @returns reclaimed bytes.
 */
function groupBytes(group) {
  let bytes = 0
  for (const size of group.inos.values()) bytes += size
  return bytes
}

/**
 * Reclaim unreferenced durable attachment objects older than the grace period.
 * When any log is unreadable or live writes cannot be flushed, removal is
 * skipped, because a missed reference could delete a live attachment.
 * @param ctx - plugin context.
 * @param options - apply flag and grace period.
 * @param warnings - shared warning sink.
 * @returns attachment cleanup report.
 */
async function cleanupAttachments(ctx, { apply, graceDays, warnings }) {
  const report = {
    scannedLogs: 0,
    unreadableLogs: 0,
    referencedDigests: 0,
    candidates: 0,
    candidateBytes: 0,
    retainedByGrace: 0,
    removed: 0,
    removedBytes: 0,
    blocked: false,
    blockedReasons: [],
  }
  const blockedReasons = []
  const persistence = ctx.sessionPersistence ?? ctx.get?.('sessionPersistence')
  const flushAvailable = typeof persistence?.flush === 'function'
  let flushHealthy = flushAvailable
  if (!flushAvailable) blockedReasons.push('session persistence provides no flush barrier for live writes')
  const flush = async (stage) => {
    if (!flushHealthy) return
    try {
      await persistence.flush()
    } catch (error) {
      flushHealthy = false
      blockedReasons.push(`flushing live session writes failed (${stage}): ${describe(error)}`)
    }
  }

  const refs = new Set()
  const scanned = new Map()
  const scanProblems = new Map()
  const inventoryProblems = new Set()
  const scanLog = async (log) => {
    const identity = `${log.size}:${log.mtimeMs}`
    if (scanned.get(log.path) === identity) return
    scanned.set(log.path, identity)
    try {
      await collectLogDigests(log.path, refs)
      scanProblems.delete(log.path)
    } catch (error) {
      scanProblems.set(log.path, `cannot read ${log.path}: ${describe(error)}`)
    }
  }
  const scanInventory = async (current) => {
    for (const problem of current.problems) inventoryProblems.add(problem)
    for (const log of current.logs) await scanLog(log)
  }

  await flush('before scan')
  const root = sessionsRoot(ctx)
  let inventory = await collectSessionLogsStrict(root)
  let lastSignature = logInventorySignature(inventory)
  await scanInventory(inventory)

  // A session created, appended, or migrated during the multi-second scan may
  // reference an old object the scan did not see. Drain writers and rescan
  // changed/new logs until the inventory settles. References only accumulate,
  // so an older version can retain an object but never cause a deletion.
  let stable = false
  for (let attempt = 0; attempt < ATTACHMENT_STABILITY_RECHECKS; attempt += 1) {
    await flush('during scan')
    const current = await collectSessionLogsStrict(root)
    const signature = logInventorySignature(current)
    if (signature === lastSignature) {
      inventory = current
      stable = true
      break
    }
    await scanInventory(current)
    inventory = current
    lastSignature = signature
  }

  const { entries, blockedDigests } = await enumerateAttachmentEntries(ctx, warnings)
  report.scannedLogs = inventory.logs.length
  report.referencedDigests = refs.size
  const problems = [...new Set([...inventoryProblems, ...scanProblems.values()])]
  report.unreadableLogs = problems.length
  for (const problem of problems.slice(0, 3)) warnings.push(`attachment scan: ${problem}`)
  if (problems.length > 3) warnings.push(`attachment scan: ${problems.length - 3} more unreadable session path(s)`)
  if (!stable) blockedReasons.push('session logs kept changing while the attachment reference scan was running')
  if (problems.length > 0) {
    blockedReasons.push(`${problems.length} session log(s) or directory(ies) could not be read`)
  }

  const groups = new Map()
  for (const entry of entries) {
    let group = groups.get(entry.digest)
    if (group === undefined) {
      group = { digest: entry.digest, entries: [], inos: new Map(), maxMtimeMs: 0 }
      groups.set(entry.digest, group)
    }
    group.entries.push(entry)
    group.inos.set(entry.ino, entry.size)
    if (entry.mtimeMs > group.maxMtimeMs) group.maxMtimeMs = entry.mtimeMs
  }

  const cutoff = Date.now() - graceDays * DAY_MS
  const candidates = []
  for (const group of groups.values()) {
    if (refs.has(group.digest)) continue
    if (blockedDigests.has(group.digest)) {
      warnings.push(`attachment object ${group.digest} was left untouched because its directory holds unexpected entries`)
      continue
    }
    if (group.maxMtimeMs >= cutoff) {
      report.retainedByGrace += 1
      continue
    }
    const bytes = groupBytes(group)
    candidates.push({ group, bytes })
    report.candidates += 1
    report.candidateBytes += bytes
  }

  report.blockedReasons = blockedReasons
  report.blocked = blockedReasons.length > 0
  if (!apply) {
    for (const reason of blockedReasons) warnings.push(`attachment scan incomplete: ${reason}`)
    return report
  }
  if (blockedReasons.length > 0) {
    for (const reason of blockedReasons) warnings.push(`attachment removal skipped: ${reason}`)
    return report
  }

  for (const { group, bytes } of candidates) {
    let complete = true
    for (const entry of group.entries) {
      try {
        await fsp.unlink(entry.path)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          complete = false
          warnings.push(`cannot remove attachment file ${entry.path}: ${describe(error)}`)
        }
      }
    }
    if (!complete) continue
    const digestDirs = new Set(group.entries.filter((entry) => entry.kind === 'fileRef').map((entry) => entry.digestDir))
    for (const directory of digestDirs) {
      try {
        await fsp.rmdir(directory)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') {
          warnings.push(`cannot remove attachment directory ${directory}: ${describe(error)}`)
        }
      }
    }
    report.removed += 1
    report.removedBytes += bytes
  }

  const prefixDirs = new Set(entries.map((entry) => entry.prefixDir))
  for (const directory of [...prefixDirs].sort((left, right) => right.length - left.length)) {
    try {
      await fsp.rmdir(directory)
    } catch {
      // Still populated or already gone.
    }
  }
  return report
}

/**
 * Remove or report derived request-image cache files older than the grace
 * period. These files regenerate on demand and hold no durable session data.
 * @param ctx - plugin context.
 * @param options - apply flag and grace period.
 * @param warnings - shared warning sink.
 * @returns request-image cleanup report.
 */
async function cleanupRequestImages(ctx, { apply, graceDays, warnings }) {
  const report = {
    found: 0,
    candidates: 0,
    candidateBytes: 0,
    retainedByGrace: 0,
    removed: 0,
    removedBytes: 0,
  }
  const root = requestImagesDir(ctx)
  const files = []
  const directories = new Set()
  const problems = []

  const walk = async (directory) => {
    let entries
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') problems.push(`cannot read ${directory}: ${describe(error)}`)
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        directories.add(path)
        await walk(path)
        continue
      }
      if (!entry.isFile()) {
        warnings.push(`ignored non-file request-image entry ${path}`)
        continue
      }
      let info
      try {
        info = await fsp.lstat(path)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
    }
  }
  await walk(root)

  for (const problem of problems.slice(0, 3)) warnings.push(`request-image scan: ${problem}`)
  if (problems.length > 3) warnings.push(`request-image scan: ${problems.length - 3} more unreadable directory(ies)`)
  report.found = files.length
  const cutoff = Date.now() - graceDays * DAY_MS
  const candidates = files.filter((file) => file.mtimeMs < cutoff)
  report.candidates = candidates.length
  report.candidateBytes = candidates.reduce((sum, file) => sum + file.size, 0)
  report.retainedByGrace = report.found - report.candidates
  if (!apply) return report

  for (const file of candidates) {
    try {
      await fsp.unlink(file.path)
      report.removed += 1
      report.removedBytes += file.size
    } catch (error) {
      if (error?.code !== 'ENOENT') warnings.push(`cannot remove request-image file ${file.path}: ${describe(error)}`)
    }
  }
  for (const directory of [...directories].sort((left, right) => right.length - left.length)) {
    try {
      await fsp.rmdir(directory)
    } catch {
      // Still populated or already gone.
    }
  }
  return report
}

/**
 * Run the cleanup sweep selected by the caller. The default sweep is safe to
 * run at startup: it only touches stale metadata and empty directories, never
 * attachment objects or session logs.
 * @param ctx - context providing `sessionPersistence` and optional registries.
 * @param options - apply flag, optional attachment/request-image cleanup, grace days.
 * @returns a detailed cleanup report.
 */
export async function runCleanup(ctx, options = {}) {
  const apply = options.apply === true
  const includeAttachments = options.includeAttachments === true
  const includeRequestImages = options.includeRequestImages === true
  const graceDays = normalizeGraceDays(options.graceDays)
  const warnings = []
  const root = sessionsRoot(ctx)
  const alive = await collectAliveSessions(ctx, root)
  const blocked = alive.problems.length > 0
  if (blocked) {
    warnings.push('stale-session metadata was left untouched because the session store could not be read completely')
    for (const problem of alive.problems.slice(0, 3)) warnings.push(`session store scan: ${problem}`)
  }

  const orphanProjectionCache = blocked
    ? { found: [], removed: [], bytes: 0 }
    : await sweepProjectionCache(ctx, alive.isAlive, apply, warnings)
  const emptyProjectDirectories = await sweepEmptyProjectDirectories(ctx, apply, warnings)
  const deadWorkspaceReferences = blocked
    ? { found: [], removed: [], workspaceIds: [], archivedIds: [], pinnedIds: [] }
    : await cleanupWorkspaceReferences(ctx, alive.isAlive, apply, warnings)

  const report = {
    applied: apply,
    orphanProjectionCache,
    emptyProjectDirectories,
    deadWorkspaceReferences,
    warnings,
  }
  if (includeAttachments) {
    report.attachments = await cleanupAttachments(ctx, { apply, graceDays, warnings })
  }
  if (includeRequestImages) {
    report.requestImages = await cleanupRequestImages(ctx, { apply, graceDays, warnings })
  }
  return report
}
