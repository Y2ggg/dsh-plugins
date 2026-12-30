/**
 * Filesystem layout and composed-root resolution shared by the deletion and
 * maintenance paths.
 *
 * Roots are resolved the way the owning DSH services resolve them: the live
 * service identity/root wins; otherwise the composed row's configuration is
 * used; otherwise the shipped defaults (`dshHomePath('sessions')`,
 * `dshHomePath('storages')`). Relative and tilde paths follow DSH's own rules.
 *
 * @module @william-yang/dsh-session-deleter/paths
 */
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

/** Composed package that owns the on-disk session root. */
export const PERSISTENCE_PACKAGE = '@deepseek-ai/dsh-session-persistence-jsonl'
/** Composed package that owns the storages root (workspace, projection cache). */
export const STORAGE_PACKAGE = '@deepseek-ai/dsh-storage-json'
/** Composed package that owns attachments and the request-image cache. */
export const ATTACHMENT_PACKAGE = '@deepseek-ai/dsh-attachment-local'
/** One canonical session log generation. */
export const SESSION_LOG_FILE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/

/**
 * Expand the supported tilde prefixes exactly as `dsh-home-paths` does.
 * @param value - configured path.
 * @returns the expanded path.
 */
function expandHomePath(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** Resolve `<DSH home>` exactly as `resolveDshHome()` does by default. */
export function dshHome() {
  const home = process.env.DSH_HOME
  const selected = typeof home === 'string' && home.trim().length > 0 ? home : join(homedir(), '.dsh')
  return resolve(expandHomePath(selected))
}

/**
 * Read one string field from the composed configuration of a row.
 * @param ctx - plugin context that may provide `configEditor`.
 * @param packageName - composed row package name.
 * @param field - config field holding a directory.
 * @returns the configured directory, or `undefined`.
 */
export function readConfiguredField(ctx, packageName, field) {
  try {
    const editor = ctx.get('configEditor')
    if (editor === undefined || typeof editor.entries !== 'function') return undefined
    for (const entry of editor.entries()) {
      const options = entry?.options
      if (options?.name !== packageName) continue
      const value = options.config?.[field]
      if (typeof value === 'string') return value
    }
  } catch {
    // A composition without a profile context cannot answer; use defaults.
  }
  return undefined
}

/**
 * Resolve an explicit harness-home value like `resolveDshHome(configured)`.
 * @param configured - configured `dshHome`, or `undefined`.
 * @returns an absolute harness home.
 */
function resolveHomePath(configured) {
  return typeof configured === 'string' ? resolve(expandHomePath(configured)) : dshHome()
}

/**
 * Read the live JSON storage backend when it is accessible.
 * @param ctx - plugin context.
 * @returns the backend service, or `undefined`.
 */
function readStorageBackend(ctx) {
  try {
    const direct = ctx.get?.('storage.backend.json')
    if (direct !== undefined) return direct
  } catch {
    // Fall through to the hub registry.
  }
  try {
    return ctx.get?.('storage')?.backend?.get?.('json')
  } catch {
    return undefined
  }
}

/**
 * Read the live local attachment store when it is accessible.
 * @param ctx - plugin context.
 * @returns the attachment store, or `undefined`.
 */
function readAttachmentStore(ctx) {
  try {
    const store = ctx.get?.('attachments')
    if (store !== null && typeof store === 'object' && typeof store.root === 'string' && store.root !== '') return store
  } catch {
    // A composition without the local attachment service uses configured paths.
  }
  return undefined
}

/** Root holding the per-project session log directories. */
export function sessionsRoot(ctx) {
  const persistence = ctx?.sessionPersistence ?? ctx?.get?.('sessionPersistence')
  const identity = persistence?.persistenceId
  if (typeof identity === 'string') {
    try {
      const parsed = JSON.parse(identity)
      if (Array.isArray(parsed) && parsed[0] === 'jsonl' && typeof parsed[1] === 'string' && parsed[1] !== '') {
        return resolve(parsed[1])
      }
    } catch {
      // An opaque provider identity cannot name a JSONL root; use config.
    }
  }
  const configured = readConfiguredField(ctx, PERSISTENCE_PACKAGE, 'root')
  return typeof configured === 'string' ? resolve(configured) : join(dshHome(), 'sessions')
}

/** Root holding JSON storage units (`workspace`, `session_projcache`, ...). */
export function storageRoot(ctx) {
  const backend = readStorageBackend(ctx)
  if (backend !== undefined && typeof backend.root === 'string' && backend.root !== '') return resolve(backend.root)
  const configured = readConfiguredField(ctx, STORAGE_PACKAGE, 'root')
  return typeof configured === 'string' ? resolve(configured) : join(dshHome(), 'storages')
}

/** Root holding durable and cached attachments (defaults to `<DSH home>`). */
export function attachmentHome(ctx) {
  const store = readAttachmentStore(ctx)
  if (store !== undefined) {
    const versionRoot = resolve(store.root)
    if (basename(versionRoot) === 'v1' && basename(dirname(versionRoot)) === 'attachments') {
      return dirname(dirname(versionRoot))
    }
  }
  return resolveHomePath(readConfiguredField(ctx, ATTACHMENT_PACKAGE, 'dshHome'))
}

/** Per-session projection-cache directory (`session_projcache` domain records). */
export function projectionCacheDir(ctx) {
  return join(storageRoot(ctx), 'session_projcache', 'sessions')
}

/** Raw workspace storage record, used only to discover dead session ids. */
export function workspaceRecordFile(ctx) {
  return join(storageRoot(ctx), 'workspace.json')
}

/** Durable attachment version root (`attachments/v1`). */
export function attachmentStoreRoot(ctx) {
  const store = readAttachmentStore(ctx)
  if (store !== undefined) return resolve(store.root)
  return join(attachmentHome(ctx), 'attachments', 'v1')
}

/** Derived request-image cache (safe to remove; regenerated on demand). */
export function requestImagesDir(ctx) {
  return join(attachmentHome(ctx), 'cache', 'attachments', 'request-images')
}

/**
 * Encode one session id as a single safe path segment, exactly as the JSONL
 * backend does before touching the filesystem.
 * @param raw - the session id.
 * @returns the filesystem-safe segment.
 */
export function encodeSegment(raw) {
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
 * Reproduce the backend's readable project-directory key so a cold session can
 * be located without listing every project.
 * @param cwd - the session's recorded directory.
 * @returns the directory name under the store root.
 */
export function projectKey(cwd) {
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
 * Accept a directory only when it is the exact one-level session directory the
 * layout prescribes and actually holds a session artifact.
 * @param directory - candidate path.
 * @param segment - the encoded id it must be named after.
 * @returns whether the directory is a session directory.
 */
export async function isSessionDirectory(directory, segment) {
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
 * Find the directory that owns the session. The documented layout is direct;
 * the scan tolerates a header whose recorded cwd no longer matches the
 * directory the log was written under.
 * @param root - the resolved store root.
 * @param cwd - the session header's recorded directory, when present.
 * @param sessionId - the session to locate.
 * @returns the session directory, or `undefined`.
 */
export async function locateSessionDirectory(root, cwd, sessionId) {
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
 * Remove the now-empty project directory, ignoring a directory that still holds
 * other sessions or cannot be removed.
 * @param root - the resolved store root.
 * @param directory - the removed session directory.
 */
export async function pruneEmptyProjectDirectory(root, directory) {
  const project = dirname(directory)
  if (project === root || dirname(project) !== root) return
  try {
    await fsp.rmdir(project)
  } catch {
    // Still populated or protected: leave it alone.
  }
}

/**
 * List the empty project directories under the session store.
 * @param root - the resolved store root.
 * @returns absolute paths of empty project directories.
 */
export async function findEmptyProjectDirectories(root) {
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const empty = []
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const directory = join(root, project.name)
    try {
      if ((await fsp.readdir(directory)).length === 0) empty.push(directory)
    } catch {
      // Unreadable or vanished: leave it alone.
    }
  }
  return empty
}

/**
 * List every canonical session log file under the session store. Deletion
 * residue directories are skipped (their contents are already invisible).
 * @param root - the resolved store root.
 * @returns absolute log file paths.
 */
export async function listSessionLogFiles(root) {
  const files = []
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return files
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    if (project.name.includes('~deleting-')) continue
    const projectDirectory = join(root, project.name)
    let sessions
    try {
      sessions = await fsp.readdir(projectDirectory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      if (session.name.includes('~deleting-')) continue
      const sessionDirectory = join(projectDirectory, session.name)
      let entries
      try {
        entries = await fsp.readdir(sessionDirectory, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isFile() && SESSION_LOG_FILE.test(entry.name)) files.push(join(sessionDirectory, entry.name))
      }
    }
  }
  return files
}
