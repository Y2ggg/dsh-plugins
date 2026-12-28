import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deleteSession } from '../index.js'

/** A throwaway DSH_HOME with one project of synthetic session directories. */
function makeStore() {
  const home = mkdtempSync(join(tmpdir(), 'sd-test-'))
  const root = join(home, 'sessions', '--tmp-project--')
  const headers = new Map()
  const add = (id, extra = {}) => {
    const directory = join(root, id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'session.v4.jsonl.zstd'), Buffer.from('x'))
    const header = { id, cwd: '/tmp/project', ...extra }
    headers.set(id, header)
    return header
  }
  return {
    home,
    root,
    headers,
    add,
    cleanup() {
      rmSync(home, { recursive: true, force: true })
    },
  }
}

/** A fake Host context backed by the synthetic store. */
function makeContext(store, options = {}) {
  const emitted = []
  const detached = []
  const unpinned = []
  const unarchived = []
  const live = new Set(options.live ?? [])
  const snapshots = [...store.headers.values()].map(header => ({ header, revision: 'r' }))
  const registry = options.registry === undefined
    ? undefined
    : {
        deleteSession: options.registry.deleteSession,
        list: () => [{ detachSession: async (id) => { detached.push(id) } }],
        unpinSession: async (id) => { unpinned.push(id) },
        unarchiveSession: async (id) => { unarchived.push(id) },
      }
  const sessions = {
    get: (id) => (live.has(id) ? { header: store.headers.get(id) } : undefined),
    list: () => [...live].filter((id) => store.headers.has(id)).map((id) => ({ header: store.headers.get(id) })),
  }
  const agents = {
    get: (id) => (live.has(id) ? { whenIdle: async () => {} } : undefined),
  }
  return {
    emitted,
    detached,
    unpinned,
    unarchived,
    ctx: {
      get(name) {
        if (name === 'workspaceRegistry') return registry
        if (name === 'sessions') return sessions
        if (name === 'agents') return agents
        return undefined
      },
      sessionPersistence: {
        stat: async (id) => snapshots.find((snapshot) => snapshot.header.id === id),
        list: async () => snapshots,
      },
      waterfall: async () => options.activity ?? [],
      emit(event, ...args) { emitted.push([event, ...args]) },
    },
  }
}

function ownedError() {
  const error = new Error('session is already owned by an active write handle')
  error.name = 'SessionAlreadyOwnedError'
  return error
}

test('official deleteSession path announces every returned member', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    store.add('root')
    const registry = { deleteSession: async () => ['root', 'child'] }
    const { ctx, detached, unpinned, unarchived, emitted } = makeContext(store, { registry })
    const result = await deleteSession(ctx, 'root')
    assert.deepEqual(result.deletedSessionIds, ['root', 'child'])
    assert.deepEqual(emitted, [['api-session/removed', 'root'], ['api-session/removed', 'child']])
    // The registry owns its own reference cleanup; the plugin does none.
    assert.deepEqual([detached.length, unpinned.length, unarchived.length], [0, 0, 0])
  } finally {
    process.env.DSH_HOME = previous
    store.cleanup()
  }
})

test('a session live in this process falls back to directory removal and keeps ordinary forks', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    store.add('root')
    store.add('sub', { parentSession: 'root', origin: 'subagent' })
    store.add('side', { parentSession: 'root', origin: 'side' })
    store.add('fork', { parentSession: 'root' })
    const { ctx, emitted, detached, unpinned, unarchived } = makeContext(store, {
      live: ['root'],
      registry: { deleteSession: async () => { throw ownedError() } },
    })
    const result = await deleteSession(ctx, 'root')
    assert.deepEqual(result.deletedSessionIds, ['root', 'sub', 'side'])
    for (const id of ['root', 'sub', 'side']) {
      assert.equal(existsSync(join(store.root, id)), false, `${id} directory stays`)
    }
    assert.equal(existsSync(join(store.root, 'fork')), true, 'an ordinary fork must survive')
    assert.deepEqual(emitted, [
      ['api-session/removed', 'root'],
      ['api-session/removed', 'sub'],
      ['api-session/removed', 'side'],
    ])
    assert.deepEqual(detached, ['root', 'sub', 'side'])
    assert.deepEqual(unpinned, ['root', 'sub', 'side'])
    assert.deepEqual(unarchived, ['root', 'sub', 'side'])
  } finally {
    process.env.DSH_HOME = previous
    store.cleanup()
  }
})

test('a session with reported running work is refused and its directory is kept', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    store.add('root')
    const { ctx, emitted } = makeContext(store, {
      live: ['root'],
      activity: [{ kind: 'turn' }],
      registry: { deleteSession: async () => { throw ownedError() } },
    })
    await assert.rejects(deleteSession(ctx, 'root'), (error) => error.code === 'session-in-use')
    assert.equal(existsSync(join(store.root, 'root')), true)
    assert.deepEqual(emitted, [])
  } finally {
    process.env.DSH_HOME = previous
    store.cleanup()
  }
})

test('registry refusals map to stable codes', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  try {
    const cases = [
      ['WorkspaceUnknownSessionError', 'session-not-found'],
      ['WorkspaceSessionDeleteOriginError', 'subagent-session'],
      ['WorkspaceSessionDeleteUnsupportedError', 'delete-unsupported'],
      ['WorkspaceSessionReleaseTimeoutError', 'session-in-use'],
      ['WorkspaceSessionDeleteFailedError', 'delete-failed'],
    ]
    for (const [name, code] of cases) {
      const error = new Error(name)
      error.name = name
      if (name === 'WorkspaceSessionDeleteFailedError') error.remainingSessionIds = ['root']
      const { ctx } = makeContext(store, {
        registry: { deleteSession: async () => { throw error } },
      })
      await assert.rejects(deleteSession(ctx, 'root'), (thrown) => thrown.code === code)
    }
  } finally {
    process.env.DSH_HOME = previous
    store.cleanup()
  }
})

test('a blank id is rejected before any work', async () => {
  const store = makeStore()
  try {
    const { ctx } = makeContext(store, {})
    await assert.rejects(deleteSession(ctx, '   '), (error) => error.code === 'invalid-session-id')
  } finally {
    store.cleanup()
  }
})
