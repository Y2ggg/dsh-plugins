import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

/** A minimal Cordis-like Host harness that records tools, routes, listeners, and emits. */
function makePluginHarness({ headers = [], live = [], registry } = {}) {
  const tools = new Map()
  const routes = new Map()
  const listeners = new Map()
  const emitted = []
  const disposers = []

  const persistence = {
    list: async () => headers.map((header) => ({ header })),
    flush: async () => {},
  }
  const sessions = {
    get: (id) => (live.includes(id) ? { header: { id } } : undefined),
    list: () => live.map((id) => ({ header: { id } })),
  }
  const agents = { get: () => undefined, list: () => [] }
  const webServer = {
    getOrigin: () => 'http://127.0.0.1:57969',
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const get = (name) => {
    if (name === 'workspaceRegistry') return registry
    if (name === 'sessions') return sessions
    if (name === 'agents') return agents
    return undefined
  }
  const emit = (event, ...args) => { emitted.push([event, ...args]) }
  const makeScoped = () => ({
    get,
    emit,
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    webServer,
    sessionPersistence: persistence,
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {}
    },
  })
  const ctx = {
    get,
    emit,
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {}
    },
    inject(_deps, callback) {
      callback(makeScoped())
    },
  }
  apply(ctx)
  return {
    tools,
    routes,
    listeners,
    emitted,
    dispose() {
      for (const cleanup of disposers.reverse()) cleanup()
    },
  }
}

/** A fake Node response that captures the JSON body. */
function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    headersSent: false,
    body: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(body) {
      this.body = body
      this.headersSent = true
    },
  }
}

/** Invoke one registered route with a synthetic Node request. */
async function callRoute(route, { method, headers = {}, body }) {
  const request = new EventEmitter()
  request.url = route.path
  request.method = method
  request.headers = headers
  const response = makeResponse()
  const pending = Promise.resolve(route.handler(request, response))
  if (body !== undefined) {
    request.emit('data', Buffer.from(JSON.stringify(body)))
    request.emit('end')
  }
  await pending
  return {
    status: response.statusCode,
    headers: response.headers,
    payload: response.body === undefined ? undefined : JSON.parse(response.body),
  }
}

function makeStore() {
  const home = mkdtempSync(join(tmpdir(), 'sd-plugin-'))
  const sessions = join(home, 'sessions')
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(sessions, { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  return { home, sessions, cacheDir }
}

test('the cleanup tool reports a dry run, applies cleanup, and records tombstones for the Client', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  const harness = makePluginHarness({ headers: [{ id: 'alive' }] })
  try {
    const aliveDirectory = join(store.sessions, '--project--', 'alive')
    mkdirSync(aliveDirectory, { recursive: true })
    writeFileSync(join(aliveDirectory, 'session.v4.jsonl'), 'x')
    const emptyProject = join(store.sessions, '--empty--')
    mkdirSync(emptyProject)
    const aliveCache = join(store.cacheDir, 'alive.json')
    const orphanCache = join(store.cacheDir, 'orphan-x.json')
    writeFileSync(aliveCache, '{}')
    writeFileSync(orphanCache, '{}')

    const cleanupTool = harness.tools.get('session_cleanup')
    assert.ok(cleanupTool, 'session_cleanup is registered')
    assert.ok(harness.tools.has('session_delete'), 'session_delete is registered')
    assert.ok(harness.routes.has('/api/session-deleter/delete'))
    assert.ok(harness.routes.has('/api/session-deleter/tombstones'))
    assert.equal(cleanupTool.parameters.additionalProperties, false)

    const dry = await cleanupTool.execute({})
    assert.equal(dry.applied, false)
    assert.equal(dry.orphanProjectionCache, 1)
    assert.equal(dry.removedProjectionCache, 0)
    assert.equal(dry.emptyProjectDirectories, 1)
    assert.equal(dry.removedEmptyProjectDirectories, 0)
    assert.deepEqual(Object.keys(dry).sort(), Object.keys(cleanupTool.output.schema.properties).sort())
    assert.deepEqual(cleanupTool.output.schema.required, Object.keys(cleanupTool.output.schema.properties))
    assert.equal(existsSync(orphanCache), true)
    assert.equal(existsSync(emptyProject), true)
    assert.deepEqual(harness.emitted, [])
    const dryRender = cleanupTool.output.render({}, dry)
    assert.match(dryRender[0].text, /Dry run — nothing was removed/)

    const applied = await cleanupTool.execute({ apply: true })
    assert.equal(applied.applied, true)
    assert.equal(applied.removedProjectionCache, 1)
    assert.equal(applied.removedEmptyProjectDirectories, 1)
    assert.equal(existsSync(orphanCache), false)
    assert.equal(existsSync(emptyProject), false)
    assert.equal(existsSync(aliveCache), true)
    assert.deepEqual(harness.emitted, [['api-session/removed', 'orphan-x']])
    assert.match(cleanupTool.output.render({}, applied)[0].text, /Cleanup finished/)

    const tombstones = await callRoute(harness.routes.get('/api/session-deleter/tombstones'), {
      method: 'GET',
      headers: { 'x-session-deleter': '1' },
    })
    assert.equal(tombstones.status, 200)
    assert.equal(tombstones.payload.ok, true)
    assert.ok(tombstones.payload.sessionIds.includes('orphan-x'))

    await assert.rejects(cleanupTool.execute({ graceDays: -1 }), /graceDays must be an integer/)
  } finally {
    harness.dispose()
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('the delete route shares tombstones with the Client and enforces its guards', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  const harness = makePluginHarness({
    registry: { deleteSession: async (id) => [id] },
  })
  try {
    const rootCache = join(store.cacheDir, 'root.json')
    writeFileSync(rootCache, '{"title":"to delete"}')
    const route = harness.routes.get('/api/session-deleter/delete')
    const deleted = await callRoute(route, {
      method: 'POST',
      headers: {
        origin: 'http://127.0.0.1:57969',
        'content-type': 'application/json',
        'x-session-deleter': '1',
      },
      body: { sessionId: 'root' },
    })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.payload.ok, true)
    assert.deepEqual(deleted.payload.deletedSessionIds, ['root'])
    assert.equal(deleted.payload.cleanup.projectionCacheRemoved, 1)
    assert.equal(existsSync(rootCache), false)
    assert.deepEqual(harness.emitted, [['api-session/removed', 'root']])

    const tombstones = await callRoute(harness.routes.get('/api/session-deleter/tombstones'), {
      method: 'GET',
      headers: { 'x-session-deleter': '1' },
    })
    assert.deepEqual(tombstones.payload.sessionIds, ['root'])

    const unmarked = await callRoute(harness.routes.get('/api/session-deleter/tombstones'), {
      method: 'GET',
      headers: {},
    })
    assert.equal(unmarked.status, 403)
    assert.equal(unmarked.payload.ok, false)

    const crossSite = await callRoute(harness.routes.get('/api/session-deleter/tombstones'), {
      method: 'GET',
      headers: { origin: 'http://evil.example', 'x-session-deleter': '1' },
    })
    assert.equal(crossSite.status, 403)
  } finally {
    harness.dispose()
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('a registry-announced deletion clears cache, prunes empty dirs, and adds a tombstone', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  const harness = makePluginHarness()
  try {
    const project = join(store.sessions, '--project--')
    const sessionDirectory = join(project, 'gone')
    mkdirSync(sessionDirectory, { recursive: true })
    const cacheFile = join(store.cacheDir, 'gone.json')
    writeFileSync(cacheFile, '{}')
    // Simulate the registry's removal of stored history before its event.
    rmSync(sessionDirectory, { recursive: true, force: true })
    const listener = harness.listeners.get('workspace/session-deleted')
    assert.equal(typeof listener, 'function')
    await listener({ sessionIds: ['gone'] })
    assert.equal(existsSync(cacheFile), false)
    assert.equal(existsSync(project), false)
    const tombstones = await callRoute(harness.routes.get('/api/session-deleter/tombstones'), {
      method: 'GET',
      headers: { 'x-session-deleter': '1' },
    })
    assert.deepEqual(tombstones.payload.sessionIds, ['gone'])
    assert.deepEqual(harness.emitted, [['api-session/removed', 'gone']])

    // The projection cache may write once more when a live Session disposes;
    // the disposal listener removes that late write.
    writeFileSync(cacheFile, '{"late":true}')
    const disposed = harness.listeners.get('session/disposed')
    assert.equal(typeof disposed, 'function')
    disposed({ id: 'gone' })
    for (let attempt = 0; attempt < 50 && existsSync(cacheFile); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(existsSync(cacheFile), false)

    // A new session reusing the id clears the Host tombstone.
    const created = harness.listeners.get('session/created')
    assert.equal(typeof created, 'function')
    created({ id: 'gone' })
    const cleared = await callRoute(harness.routes.get('/api/session-deleter/tombstones'), {
      method: 'GET',
      headers: { 'x-session-deleter': '1' },
    })
    assert.deepEqual(cleared.payload.sessionIds, [])
  } finally {
    harness.dispose()
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})

test('an official partial deletion announces gone members and reports the remaining ones', async () => {
  const store = makeStore()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = store.home
  let harness
  const registry = {
    async deleteSession(id) {
      const listener = harness.listeners.get('workspace/session-deleted')
      if (listener !== undefined) await listener({ sessionIds: ['gone'] })
      const error = new Error('partial failure')
      error.name = 'WorkspaceSessionDeleteFailedError'
      error.remainingSessionIds = [id]
      throw error
    },
  }
  harness = makePluginHarness({ registry })
  try {
    const goneCache = join(store.cacheDir, 'gone.json')
    writeFileSync(goneCache, '{}')
    const result = await callRoute(harness.routes.get('/api/session-deleter/delete'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-session-deleter': '1',
      },
      body: { sessionId: 'root' },
    })
    assert.equal(result.status, 500)
    assert.equal(result.payload.code, 'delete-failed')
    assert.deepEqual(result.payload.remainingSessionIds, ['root'])
    assert.equal(existsSync(goneCache), false)
    assert.deepEqual(harness.emitted, [['api-session/removed', 'gone']])
    const tombstones = await callRoute(harness.routes.get('/api/session-deleter/tombstones'), {
      method: 'GET',
      headers: { 'x-session-deleter': '1' },
    })
    assert.ok(tombstones.payload.sessionIds.includes('gone'))
  } finally {
    harness.dispose()
    process.env.DSH_HOME = previous
    rmSync(store.home, { recursive: true, force: true })
  }
})
