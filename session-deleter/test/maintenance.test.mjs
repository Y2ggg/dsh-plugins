import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { normalizeGraceDays, runCleanup } from '../cleanup.js'

const DAY_MS = 86_400_000
const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const DIGEST_C = 'c'.repeat(64)
const DIGEST_D = 'd'.repeat(64)
const DIGEST_E = 'e'.repeat(64)

/** A throwaway DSH home with the standard session, storage, and attachment roots. */
function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'sd-maint-'))
  const sessions = join(home, 'sessions')
  mkdirSync(sessions, { recursive: true })
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  return {
    home,
    sessions,
    cacheDir: join(home, 'storages', 'session_projcache', 'sessions'),
    workspaceFile: join(home, 'storages', 'workspace.json'),
    attachments: join(home, 'attachments', 'v1'),
    requestImages: join(home, 'cache', 'attachments', 'request-images'),
  }
}

/** Create one synthetic session directory and its log. */
function addSession(store, project, id, { content = 'x', compressed = false } = {}) {
  const directory = join(store.sessions, project, id)
  mkdirSync(directory, { recursive: true })
  const file = join(directory, compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl')
  writeFileSync(file, content)
  return { directory, file }
}

/** Create one projection-cache file by literal file name. */
function addCacheFile(store, name, content = '{}') {
  const file = join(store.cacheDir, name)
  writeFileSync(file, content)
  return file
}

/** Create one durable image object under `attachments/v1/objects`. */
function addImageObject(store, digest, content) {
  const directory = join(store.attachments, 'objects', digest.slice(0, 2))
  mkdirSync(directory, { recursive: true })
  const file = join(directory, digest)
  writeFileSync(file, content)
  return file
}

/** Create one durable file object plus its hard-linked reference path. */
function addFileObject(store, digest, content, name) {
  const objectDir = join(store.attachments, 'file-objects', digest.slice(0, 2))
  mkdirSync(objectDir, { recursive: true })
  const objectFile = join(objectDir, digest)
  writeFileSync(objectFile, content)
  const referenceDir = join(store.attachments, 'files', digest.slice(0, 2), digest)
  mkdirSync(referenceDir, { recursive: true })
  const referenceFile = join(referenceDir, name)
  linkSync(objectFile, referenceFile)
  return { objectFile, referenceFile, referenceDir }
}

/** Create one request-image cache file and its prefix directory. */
function addRequestImage(store, prefix, name, content) {
  const directory = join(store.requestImages, prefix)
  mkdirSync(directory, { recursive: true })
  const file = join(directory, name)
  writeFileSync(file, content)
  return file
}

/** Age a path by a number of days. */
function makeOld(path, days = 10) {
  const when = new Date(Date.now() - days * DAY_MS)
  utimesSync(path, when, when)
}

/** Write the workspace storage record in the DSH 0.4 shape. */
function writeWorkspaceRecord(store, state) {
  const workspaces = {}
  for (const [id, record] of Object.entries(state.workspaces)) {
    workspaces[id] = {
      title: 'workspace',
      defaultEnvironmentId: 'environment',
      sessionIds: [...record.sessionIds],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
  }
  const raw = {
    unit: { name: 'workspace', version: 3 },
    global: {
      initialized: true,
      workspaceIds: Object.keys(workspaces),
      archivedSessionIds: [...state.archived],
      pinnedSessionIds: [...state.pinned],
    },
    tables: { workspaces, environments: {} },
  }
  writeFileSync(store.workspaceFile, JSON.stringify(raw, null, 2))
}

/**
 * A minimal workspace-registry double that persists through the same public
 * methods the plugin uses and mirrors the raw workspace record.
 */
function makeRegistry(store, state) {
  writeWorkspaceRecord(store, state)
  return {
    state,
    get archivedSessionIds() { return [...state.archived] },
    get pinnedSessionIds() { return [...state.pinned] },
    list() {
      return Object.entries(state.workspaces).map(([id, record]) => ({
        id,
        accounts: (sessionId) => record.sessionIds.includes(sessionId),
        detachSession: async (sessionId) => {
          record.sessionIds = record.sessionIds.filter((id) => id !== sessionId)
          writeWorkspaceRecord(store, state)
        },
      }))
    },
    async unpinSession(sessionId) {
      state.pinned = state.pinned.filter((id) => id !== sessionId)
      writeWorkspaceRecord(store, state)
    },
    async unarchiveSession(sessionId) {
      state.archived = state.archived.filter((id) => id !== sessionId)
      writeWorkspaceRecord(store, state)
    },
  }
}

/** A minimal Host context for cleanup routines. */
function makeContext({ headers = [], live = [], registry, flushMode = 'ok', listError } = {}) {
  let flushCalls = 0
  const persistence = {
    list: async () => {
      if (listError !== undefined) throw listError
      return headers.map((header) => ({ header }))
    },
    stat: async (id) => {
      const header = headers.find((candidate) => candidate.id === id)
      return header === undefined ? undefined : { header }
    },
    flush: async () => {
      flushCalls += 1
      if (flushMode === 'throw') throw new Error('flush failed')
    },
  }
  if (flushMode === 'missing') delete persistence.flush
  const sessions = {
    get: (id) => (live.includes(id) ? { header: { id } } : undefined),
    list: () => live.map((id) => ({ header: { id } })),
  }
  return {
    ctx: {
      get(name) {
        if (name === 'workspaceRegistry') return registry
        if (name === 'sessions') return sessions
        if (name === 'agents') return { get: () => undefined, list: () => [] }
        return undefined
      },
      sessionPersistence: persistence,
      emit() {},
    },
    flushCalls: () => flushCalls,
  }
}

test('orphan sweep reports in a dry run and removes stale cache, dead references, and empty dirs on apply', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    addSession(store, '--project-alive--', 'alive')
    addSession(store, '--project-corrupt--', 'corrupt', { content: 'not a real log' })
    const emptyProject = join(store.sessions, '--project-empty--')
    mkdirSync(emptyProject)
    const aliveCache = addCacheFile(store, 'alive.json')
    const corruptCache = addCacheFile(store, 'corrupt.json')
    const liveOnlyCache = addCacheFile(store, 'live-only.json')
    const orphanCache = addCacheFile(store, 'orphan-a.json', '{"secret":1}')
    const orphanBackup = addCacheFile(store, 'orphan-a.json.bak.123', '{"secret":2}')
    const otherOrphanCache = addCacheFile(store, 'orphan-b.json')
    const state = {
      workspaces: { 'workspace-1': { sessionIds: ['alive', 'dead-ws'] } },
      archived: ['alive', 'dead-archive'],
      pinned: ['dead-pin'],
    }
    const registry = makeRegistry(store, state)
    const { ctx } = makeContext({
      headers: [{ id: 'alive' }, { id: 'corrupt' }],
      live: ['live-only'],
      registry,
    })

    const dry = await runCleanup(ctx, { apply: false })
    assert.deepEqual(dry.orphanProjectionCache.found.sort(), ['orphan-a', 'orphan-b'])
    assert.equal(dry.orphanProjectionCache.bytes, 12 + 12 + 2)
    assert.deepEqual(dry.orphanProjectionCache.removed, [])
    assert.deepEqual(dry.emptyProjectDirectories.found, [emptyProject])
    assert.deepEqual(dry.emptyProjectDirectories.removed, [])
    assert.deepEqual(dry.deadWorkspaceReferences.found.sort(), ['dead-archive', 'dead-pin', 'dead-ws'])
    assert.deepEqual(dry.deadWorkspaceReferences.removed, [])
    assert.deepEqual(dry.warnings, [])
    for (const file of [aliveCache, corruptCache, liveOnlyCache, orphanCache, orphanBackup, otherOrphanCache]) {
      assert.equal(existsSync(file), true, `${file} is untouched by a dry run`)
    }
    assert.equal(existsSync(emptyProject), true)
    assert.deepEqual(state.workspaces['workspace-1'].sessionIds, ['alive', 'dead-ws'])
    assert.deepEqual(state.archived, ['alive', 'dead-archive'])
    assert.deepEqual(state.pinned, ['dead-pin'])

    const applied = await runCleanup(ctx, { apply: true })
    assert.deepEqual(applied.orphanProjectionCache.found.sort(), ['orphan-a', 'orphan-b'])
    assert.deepEqual(applied.orphanProjectionCache.removed.sort(), ['orphan-a', 'orphan-b'])
    assert.equal(applied.orphanProjectionCache.bytes, 26)
    assert.deepEqual(applied.emptyProjectDirectories.removed, [emptyProject])
    assert.deepEqual(applied.deadWorkspaceReferences.found.sort(), ['dead-archive', 'dead-pin', 'dead-ws'])
    assert.deepEqual(applied.deadWorkspaceReferences.removed.sort(), ['dead-archive', 'dead-pin', 'dead-ws'])
    assert.deepEqual(applied.warnings, [])

    for (const file of [orphanCache, orphanBackup, otherOrphanCache]) {
      assert.equal(existsSync(file), false, `${file} is removed`)
    }
    for (const file of [aliveCache, corruptCache, liveOnlyCache]) {
      assert.equal(existsSync(file), true, `${file} is kept`)
    }
    assert.equal(existsSync(emptyProject), false)
    assert.deepEqual(state.workspaces['workspace-1'].sessionIds, ['alive'])
    assert.deepEqual(state.archived, ['alive'])
    assert.deepEqual(state.pinned, [])
    const raw = JSON.parse(readFileSync(store.workspaceFile, 'utf8'))
    assert.deepEqual(raw.tables.workspaces['workspace-1'].sessionIds, ['alive'])
    assert.deepEqual(raw.global.archivedSessionIds, ['alive'])
    assert.deepEqual(raw.global.pinnedSessionIds, [])

    const again = await runCleanup(ctx, { apply: true })
    assert.deepEqual(again.orphanProjectionCache.found, [])
    assert.deepEqual(again.orphanProjectionCache.removed, [])
    assert.deepEqual(again.emptyProjectDirectories.found, [])
    assert.deepEqual(again.deadWorkspaceReferences.found, [])
    assert.deepEqual(again.deadWorkspaceReferences.removed, [])
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('a missing session store leaves stale metadata untouched', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sd-maint-missing-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
    mkdirSync(cacheDir, { recursive: true })
    const orphan = join(cacheDir, 'orphan.json')
    writeFileSync(orphan, '{}')
    const store = {
      home,
      sessions: join(home, 'sessions'),
      cacheDir,
      workspaceFile: join(home, 'storages', 'workspace.json'),
    }
    const state = { workspaces: { 'workspace-1': { sessionIds: ['dead-ws'] } }, archived: [], pinned: [] }
    const registry = makeRegistry(store, state)
    const { ctx } = makeContext({ registry })
    const report = await runCleanup(ctx, { apply: true })
    assert.deepEqual(report.orphanProjectionCache.found, [])
    assert.deepEqual(report.orphanProjectionCache.removed, [])
    assert.deepEqual(report.deadWorkspaceReferences.found, [])
    assert.ok(report.warnings.some((warning) => warning.includes('session store could not be read completely')))
    assert.equal(existsSync(orphan), true)
    assert.deepEqual(state.workspaces['workspace-1'].sessionIds, ['dead-ws'])
  } finally {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a persistence list failure aborts the sweep instead of guessing', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const orphan = addCacheFile(store, 'orphan.json')
    const { ctx } = makeContext({ listError: new Error('store offline') })
    await assert.rejects(runCleanup(ctx, { apply: true }), /cannot list stored sessions: store offline/)
    assert.equal(existsSync(orphan), true)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('attachment GC keeps referenced and fresh objects, removes old unreferenced objects, and honors dry-run', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const referencedImage = JSON.stringify({
      type: 'image',
      attachment: { attachmentId: `sha256:${DIGEST_A}`, mediaType: 'image/png', bytes: 7 },
    })
    addSession(store, '--project-logs--', 's1', {
      content: zstdCompressSync(Buffer.from(referencedImage)),
      compressed: true,
    })
    addSession(store, '--project-logs--', 's2', {
      content: `${JSON.stringify({ type: 'user', text: `file digest ${DIGEST_B} and a path` })}\n`,
    })

    const objectA = addImageObject(store, DIGEST_A, 'image-a')
    const objectB = addImageObject(store, DIGEST_B, 'image-b')
    const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
    const objectD = addImageObject(store, DIGEST_D, 'fresh-d')
    const fileE = addFileObject(store, DIGEST_E, 'file-e', 'report.pdf')
    const oldRequest = addRequestImage(store, 'ab', 'old-image', 'old-request')
    const newRequest = addRequestImage(store, 'cd', 'new-image', 'new-request')

    for (const path of [objectA, objectB, objectC, fileE.objectFile, fileE.referenceFile, oldRequest]) {
      makeOld(path)
    }

    const { ctx, flushCalls } = makeContext({ headers: [{ id: 's1' }, { id: 's2' }] })
    const dry = await runCleanup(ctx, {
      apply: false,
      includeAttachments: true,
      includeRequestImages: true,
      graceDays: 7,
    })
    assert.equal(flushCalls(), 2)
    assert.equal(dry.attachments.scannedLogs, 2)
    assert.equal(dry.attachments.unreadableLogs, 0)
    assert.equal(dry.attachments.referencedDigests, 2)
    assert.equal(dry.attachments.candidates, 2)
    assert.equal(dry.attachments.candidateBytes, 8 + 6)
    assert.equal(dry.attachments.retainedByGrace, 1)
    assert.equal(dry.attachments.removed, 0)
    assert.equal(dry.attachments.blocked, false)
    assert.equal(dry.requestImages.found, 2)
    assert.equal(dry.requestImages.candidates, 1)
    assert.equal(dry.requestImages.removed, 0)
    assert.equal(dry.requestImages.retainedByGrace, 1)
    assert.deepEqual(dry.warnings, [])
    for (const path of [objectA, objectB, objectC, objectD, fileE.objectFile, fileE.referenceFile, oldRequest, newRequest]) {
      assert.equal(existsSync(path), true, `${path} survives a dry run`)
    }

    const applied = await runCleanup(ctx, {
      apply: true,
      includeAttachments: true,
      includeRequestImages: true,
      graceDays: 7,
    })
    assert.equal(applied.attachments.candidates, 2)
    assert.equal(applied.attachments.removed, 2)
    assert.equal(applied.attachments.removedBytes, 8 + 6)
    assert.equal(applied.attachments.retainedByGrace, 1)
    assert.equal(applied.requestImages.removed, 1)
    assert.equal(applied.requestImages.removedBytes, 11)
    assert.equal(applied.requestImages.retainedByGrace, 1)
    assert.deepEqual(applied.warnings, [])
    assert.equal(existsSync(objectA), true, 'a referenced object stays')
    assert.equal(existsSync(objectB), true, 'a bare-digest reference also protects its object')
    assert.equal(existsSync(objectC), false)
    assert.equal(existsSync(objectD), true, 'a fresh unreferenced object stays')
    assert.equal(existsSync(fileE.objectFile), false)
    assert.equal(existsSync(fileE.referenceFile), false)
    assert.equal(existsSync(fileE.referenceDir), false)
    assert.equal(existsSync(oldRequest), false)
    assert.equal(existsSync(newRequest), true)

    const again = await runCleanup(ctx, {
      apply: true,
      includeAttachments: true,
      includeRequestImages: true,
      graceDays: 7,
    })
    assert.equal(again.attachments.candidates, 0)
    assert.equal(again.attachments.removed, 0)
    assert.equal(again.attachments.retainedByGrace, 1)
    assert.equal(again.requestImages.candidates, 0)
    assert.equal(again.requestImages.removed, 0)
    assert.equal(again.requestImages.retainedByGrace, 1)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('an unreadable log blocks attachment removal but still allows request-image cache cleanup', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    addSession(store, '--project-logs--', 's1', {
      content: `${JSON.stringify({ type: 'user', text: `referenced ${DIGEST_A}` })}\n`,
    })
    const invalidZstd = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('garbage')])
    addSession(store, '--project-logs--', 's2', { content: invalidZstd, compressed: true })
    const objectA = addImageObject(store, DIGEST_A, 'image-a')
    const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
    makeOld(objectA)
    makeOld(objectC)
    const oldRequest = addRequestImage(store, 'ab', 'old-image', 'old-request')
    makeOld(oldRequest)

    const { ctx } = makeContext({ headers: [{ id: 's1' }, { id: 's2' }] })
    const report = await runCleanup(ctx, {
      apply: true,
      includeAttachments: true,
      includeRequestImages: true,
      graceDays: 7,
    })
    assert.equal(report.attachments.blocked, true)
    assert.equal(report.attachments.unreadableLogs, 1)
    assert.equal(report.attachments.removed, 0)
    assert.equal(report.attachments.candidates, 1)
    assert.ok(report.warnings.some((warning) => warning.includes('attachment removal skipped')))
    assert.equal(existsSync(objectA), true)
    assert.equal(existsSync(objectC), true, 'no attachment object is removed while a log is unreadable')
    assert.equal(report.requestImages.removed, 1)
    assert.equal(existsSync(oldRequest), false)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('a failing or missing flush barrier blocks attachment removal', async () => {
  for (const flushMode of ['throw', 'missing']) {
    const store = makeHome()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = store.home
    try {
      addSession(store, '--project-logs--', 's1', {
        content: `${JSON.stringify({ type: 'user', text: `referenced ${DIGEST_A}` })}\n`,
      })
      const objectA = addImageObject(store, DIGEST_A, 'image-a')
      const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
      makeOld(objectA)
      makeOld(objectC)
      const { ctx } = makeContext({ headers: [{ id: 's1' }], flushMode })
      const report = await runCleanup(ctx, {
        apply: true,
        includeAttachments: true,
        graceDays: 7,
      })
      assert.equal(report.attachments.blocked, true, `blocked for ${flushMode}`)
      assert.equal(report.attachments.removed, 0)
      assert.ok(report.warnings.some((warning) => warning.includes('attachment removal skipped')))
      assert.equal(existsSync(objectA), true)
      assert.equal(existsSync(objectC), true)
    } finally {
      process.env.DSH_HOME = previous
      rmSync(store.home, { recursive: true, force: true })
    }
  }
})

test('a session created after the alive snapshot is not swept', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const lateCache = addCacheFile(store, 'late-session.json')
    const state = {
      workspaces: { 'workspace-1': { sessionIds: ['late-ws'] } },
      archived: [],
      pinned: [],
    }
    const registry = makeRegistry(store, state)
    const { ctx } = makeContext({ headers: [], registry })
    // The session materializes between the alive scan and the mutation.
    ctx.sessionPersistence.stat = async (id) => (
      id === 'late-session' || id === 'late-ws' ? { header: { id } } : undefined
    )

    const applied = await runCleanup(ctx, { apply: true })
    assert.deepEqual(applied.orphanProjectionCache.found, [])
    assert.deepEqual(applied.orphanProjectionCache.removed, [])
    assert.deepEqual(applied.deadWorkspaceReferences.found, [])
    assert.deepEqual(applied.deadWorkspaceReferences.removed, [])
    assert.equal(existsSync(lateCache), true)
    assert.deepEqual(state.workspaces['workspace-1'].sessionIds, ['late-ws'])

    // A dry run still reports the snapshot candidates.
    const dry = await runCleanup(ctx, { apply: false })
    assert.deepEqual(dry.orphanProjectionCache.found, ['late-session'])
    assert.deepEqual(dry.deadWorkspaceReferences.found, ['late-ws'])
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('attachment reference scan rescans logs changed during the scan', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const log = addSession(store, '--project-logs--', 's1', {
      content: `${JSON.stringify({ text: `referenced ${DIGEST_A}` })}\n`,
    })
    const objectA = addImageObject(store, DIGEST_A, 'image-a')
    const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
    makeOld(objectA)
    makeOld(objectC)
    const { ctx } = makeContext({ headers: [{ id: 's1' }] })
    let flushes = 0
    ctx.sessionPersistence.flush = async () => {
      flushes += 1
      if (flushes === 2) {
        // A prompt sent during the scan adds a reference to the old object.
        writeFileSync(log.file, `${JSON.stringify({ text: `referenced ${DIGEST_A} and ${DIGEST_C}` })}\n`)
      }
    }

    const report = await runCleanup(ctx, { apply: true, includeAttachments: true, graceDays: 7 })
    assert.equal(flushes, 3)
    assert.equal(report.attachments.blocked, false)
    assert.equal(report.attachments.referencedDigests, 2)
    assert.equal(report.attachments.candidates, 0)
    assert.equal(report.attachments.removed, 0)
    assert.deepEqual(report.warnings, [])
    assert.equal(existsSync(objectA), true)
    assert.equal(existsSync(objectC), true, 'the rescanned reference protects the object')
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('attachment removal is skipped when session logs keep changing during the scan', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const log = addSession(store, '--project-logs--', 's1', {
      content: `${JSON.stringify({ text: `referenced ${DIGEST_A}` })}\n`,
    })
    const objectA = addImageObject(store, DIGEST_A, 'image-a')
    const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
    makeOld(objectA)
    makeOld(objectC)
    const { ctx } = makeContext({ headers: [{ id: 's1' }] })
    let flushes = 0
    ctx.sessionPersistence.flush = async () => {
      flushes += 1
      appendFileSync(log.file, `${JSON.stringify({ text: `tick ${flushes}` })}\n`)
    }

    const report = await runCleanup(ctx, { apply: true, includeAttachments: true, graceDays: 7 })
    assert.equal(flushes, 4)
    assert.equal(report.attachments.blocked, true)
    assert.equal(report.attachments.candidates, 1)
    assert.equal(report.attachments.removed, 0)
    assert.ok(report.warnings.some((warning) => warning.includes('kept changing')))
    assert.equal(existsSync(objectA), true)
    assert.equal(existsSync(objectC), true)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('a plain log without JSON object lines blocks attachment removal', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    addSession(store, '--project-logs--', 's1', { content: `referenced ${DIGEST_A}\n` })
    const objectA = addImageObject(store, DIGEST_A, 'image-a')
    const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
    makeOld(objectA)
    makeOld(objectC)
    const { ctx } = makeContext({ headers: [{ id: 's1' }] })
    const report = await runCleanup(ctx, { apply: true, includeAttachments: true, graceDays: 7 })
    assert.equal(report.attachments.blocked, true)
    assert.equal(report.attachments.unreadableLogs, 1)
    assert.equal(report.attachments.removed, 0)
    assert.ok(report.warnings.some((warning) => warning.includes('not JSON object records')))
    assert.equal(existsSync(objectA), true)
    assert.equal(existsSync(objectC), true)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('unexpected session artifacts block attachment removal', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const session = addSession(store, '--project-logs--', 's1', {
      content: `${JSON.stringify({ text: `referenced ${DIGEST_A}` })}\n`,
    })
    // A migration temporary and a symlinked log both hide possible references.
    writeFileSync(join(session.directory, 'session.migration.abc.tmp'), '{}')
    symlinkSync(session.file, join(session.directory, 'session.v5.jsonl.zstd'))
    const objectA = addImageObject(store, DIGEST_A, 'image-a')
    const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
    makeOld(objectA)
    makeOld(objectC)
    const { ctx } = makeContext({ headers: [{ id: 's1' }] })
    const report = await runCleanup(ctx, { apply: true, includeAttachments: true, graceDays: 7 })
    assert.equal(report.attachments.blocked, true)
    assert.equal(report.attachments.unreadableLogs, 2)
    assert.equal(report.attachments.removed, 0)
    assert.ok(report.warnings.some((warning) => warning.includes('unexpected session')))
    assert.equal(existsSync(objectA), true)
    assert.equal(existsSync(objectC), true)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('multi-frame zstd logs are fully scanned for attachment references', async () => {
  const store = makeHome()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const first = zstdCompressSync(Buffer.from(`${JSON.stringify({ text: `sha256:${DIGEST_A}` })}\n`))
    const second = zstdCompressSync(Buffer.from(`${JSON.stringify({ text: `${DIGEST_B}` })}\n`))
    addSession(store, '--project-logs--', 's1', {
      content: Buffer.concat([first, second]),
      compressed: true,
    })
    const objectA = addImageObject(store, DIGEST_A, 'image-a')
    const objectB = addImageObject(store, DIGEST_B, 'image-b')
    const objectC = addImageObject(store, DIGEST_C, 'orphan-c')
    for (const path of [objectA, objectB, objectC]) makeOld(path)
    const { ctx } = makeContext({ headers: [{ id: 's1' }] })

    const dry = await runCleanup(ctx, { apply: false, includeAttachments: true, graceDays: 7 })
    assert.equal(dry.attachments.unreadableLogs, 0)
    assert.equal(dry.attachments.referencedDigests, 2)
    assert.equal(dry.attachments.candidates, 1)
    assert.equal(dry.attachments.removed, 0)

    const applied = await runCleanup(ctx, { apply: true, includeAttachments: true, graceDays: 7 })
    assert.equal(applied.attachments.removed, 1)
    assert.equal(existsSync(objectA), true)
    assert.equal(existsSync(objectB), true)
    assert.equal(existsSync(objectC), false)
  } finally {
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('grace period validation accepts whole days only', () => {
  assert.equal(normalizeGraceDays(undefined), 7)
  assert.equal(normalizeGraceDays(0), 0)
  assert.equal(normalizeGraceDays(3650), 3650)
  for (const bad of [-1, 1.5, 3651, '7']) {
    assert.throws(() => normalizeGraceDays(bad), /graceDays must be an integer/)
  }
})
