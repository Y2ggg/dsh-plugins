import assert from 'node:assert/strict'
import test from 'node:test'

test('Client tombstones hide ghost rows, clean drafts, and follow list changes', async () => {
  const storage = new Map([
    ['dsh.conversation.root', 'draft-root'],
    ['dsh.conversation.ghost', 'draft-ghost'],
    ['dsh.conversation.side', 'draft-side'],
    ['dsh.conversation.keep', 'draft-keep'],
    ['dsh.conversation.sub', 'draft-sub'],
    ['dsh.conversation.late', 'draft-late'],
    ['dsh.conversation.direct', 'draft-direct'],
    ['unrelated', 'keep-me'],
  ])
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  }

  const rows = [
    { id: 'root', displayTitle: 'root' },
    { id: 'ghost', displayTitle: 'ghost' },
    { id: 'keep', displayTitle: 'keep' },
    { id: 'sub', displayTitle: 'sub', origin: 'subagent' },
    { id: 'side', displayTitle: 'side', origin: 'side' },
  ]
  let state = {
    ids: rows.map((row) => row.id),
    byId: Object.fromEntries(rows.map((row) => [row.id, row])),
    phase: 'ready',
    projectionsBySession: {},
  }
  const listeners = new Set()
  const removedCalls = []
  let failRootOnce = true
  const publish = () => {
    for (const listener of [...listeners]) listener()
  }
  const setRows = (nextRows) => {
    state = {
      ...state,
      ids: nextRows.map((row) => row.id),
      byId: Object.fromEntries(nextRows.map((row) => [row.id, row])),
    }
    publish()
  }
  const getRows = () => state.ids.map((id) => state.byId[id])
  const sessions = {
    list: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    handleSessionRemoved: (id) => {
      removedCalls.push(id)
      if (id === 'root' && failRootOnce) {
        failRootOnce = false
        throw new Error('transient failure')
      }
      if (state.byId[id] === undefined) return
      setRows(getRows().filter((row) => row.id !== id))
    },
  }

  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const timers = []
  globalThis.setTimeout = (fn, milliseconds) => {
    const timer = { fn, milliseconds, cleared: false }
    timers.push(timer)
    return timer
  }
  globalThis.clearTimeout = (timer) => {
    if (timer !== null && typeof timer === 'object') timer.cleared = true
  }
  const wait = () => new Promise((resolve) => originalSetTimeout(resolve, 0))

  const fetchResponses = [
    ['ghost', 'root', 'side'],
    ['late'],
  ]
  let fetchCalls = 0
  const fetchMock = async (url, options) => {
    fetchCalls += 1
    assert.match(String(url), /\/api\/session-deleter\/tombstones$/)
    assert.equal(options.headers['x-session-deleter'], '1')
    assert.equal(options.credentials, 'same-origin')
    const ids = fetchResponses.shift() ?? []
    return { ok: true, json: async () => ({ ok: true, sessionIds: ids }) }
  }

  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const originalFetch = globalThis.fetch
  let definition
  let disposers = []
  try {
    globalThis.window = {
      __ModuleLoader__: { load(loaded) { definition = loaded } },
      location: { href: 'http://127.0.0.1:57969/' },
    }
    globalThis.document = {
      createElement: () => ({ setAttribute() {}, textContent: '', remove() {} }),
      head: { appendChild() {} },
    }
    Object.defineProperty(globalThis, 'localStorage', {
      value: localStorage,
      configurable: true,
      writable: true,
    })
    globalThis.fetch = fetchMock

    await import('../client.js')
    assert.ok(definition, 'client module registers itself')
    assert.equal(definition.id, '@william-yang/dsh-session-deleter')
    const React = {
      createElement: () => null,
      useEffect: () => {},
      useRef: (value) => ({ current: value }),
      useState: (value) => [value, () => {}],
    }
    const plugin = definition.factory((name) => {
      assert.equal(name, 'react')
      return React
    })

    const locales = new Map()
    const registrations = new Map()
    const ctx = {
      locale: {
        register(namespace, dictionaries) {
          locales.set(namespace, dictionaries)
          return () => {}
        },
      },
      slots: {
        inject(_name, callback) { callback() },
        register(registration) {
          registrations.set(registration.id, registration)
          return () => {}
        },
      },
      sessions,
      get: () => undefined,
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') disposers.push(cleanup)
        return () => {}
      },
    }

    plugin.apply(ctx)
    await wait()
    await wait()

    assert.equal(fetchCalls, 1)
    const dictionaries = locales.get('local.sessionDeleter')
    assert.ok(dictionaries.zh['dialog.description'].includes('session_cleanup'))
    assert.ok(dictionaries.en['dialog.description'].includes('session_cleanup'))
    assert.ok(dictionaries.zh['error.remaining'].includes('{ids}'))

    assert.deepEqual([...removedCalls].sort(), ['ghost', 'root'])
    assert.deepEqual(state.ids, ['root', 'keep', 'sub', 'side'])
    assert.equal(storage.has('dsh.conversation.root'), false)
    assert.equal(storage.has('dsh.conversation.ghost'), false)
    assert.equal(storage.has('dsh.conversation.side'), false)
    assert.equal(storage.has('dsh.conversation.keep'), true)
    assert.equal(storage.has('dsh.conversation.sub'), true)
    assert.equal(storage.has('dsh.conversation.late'), true)
    assert.equal(storage.has('dsh.conversation.direct'), true)
    assert.equal(storage.get('unrelated'), 'keep-me')

    const overlay = registrations.get('session-deleter.delete-dialog')
    assert.ok(overlay, 'the overlay registration exists')
    const props = overlay.inject()
    assert.equal(typeof props.markDeletedSession, 'function')
    props.markDeletedSession('direct')
    assert.equal(storage.has('dsh.conversation.direct'), false)
    // A tombstoned row that a still-live Host reintroduces is hidden again.
    setRows([...getRows(), { id: 'direct', displayTitle: 'direct' }])
    assert.equal(state.ids.includes('direct'), false)
    // A new session reusing the deleted id has a newer creation time and is not hidden.
    setRows([...getRows(), { id: 'direct', displayTitle: 'direct', updatedAt: Date.now() + 60_000 }])
    assert.equal(state.ids.includes('direct'), true)

    // The delayed tombstone refresh catches startup-sweep ids and retries a
    // transient hide failure for the still-present root row.
    setRows([...getRows(), { id: 'late', displayTitle: 'late' }])
    assert.equal(timers.length, 2)
    const timer = timers[0]
    assert.ok(timer)
    timer.fn()
    await wait()
    await wait()
    assert.equal(fetchCalls, 2)
    assert.equal(state.ids.includes('late'), false)
    assert.equal(state.ids.includes('root'), false, 'the transiently failed hide is retried')
    assert.equal(storage.has('dsh.conversation.late'), false)
    assert.equal(removedCalls.filter((id) => id === 'root').length, 2)
    assert.deepEqual([...new Set(removedCalls)].sort(), ['direct', 'ghost', 'late', 'root'])

    // A session that disappears from the list without a tombstone loses its draft.
    setRows(getRows().filter((row) => row.id !== 'keep'))
    assert.equal(storage.has('dsh.conversation.keep'), false)
    assert.equal(storage.has('dsh.conversation.sub'), true, 'subagent drafts are not swept by list diff')
    assert.equal(storage.get('unrelated'), 'keep-me')

    for (const dispose of disposers.reverse()) dispose()
    disposers = []
    for (const candidate of timers) assert.equal(candidate.cleared, true)
  } finally {
    for (const dispose of disposers.reverse()) dispose()
    globalThis.window = originalWindow
    globalThis.document = originalDocument
    if (originalLocalStorageDescriptor === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDescriptor)
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
})
