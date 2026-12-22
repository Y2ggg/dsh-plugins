import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../index.js'
import { MODELS_DEV_URL } from '../pricing.js'

/**
 * Minimal Host context double: it records the one route the plugin registers
 * and runs the scoped effects so the test can drive the real request handler.
 */
function createHost(models) {
  const routes = []
  const disposers = []
  const calls = []
  const originalFetch = globalThis.fetch

  const payload = {
    openai: {
      doc: 'https://developers.openai.com/api/docs/pricing',
      models: {
        'gpt-configured-live': {
          cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
          last_updated: '2026-12-11',
        },
        'gpt-added-later': {
          cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
          last_updated: '2026-12-12',
        },
      },
    },
  }

  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers })
    if (String(url) === MODELS_DEV_URL) {
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"price-test"' },
      })
    }
    return new Response('unavailable', { status: 503 })
  }

  const webServer = {
    getOrigin: () => 'http://127.0.0.1:49920',
    register(route) {
      routes.push(route)
      return () => {}
    },
  }

  const llm = {
    listProviders: () => [{ id: 'test-gateway', name: 'Test gateway' }],
    listModels: async () => models.map(id => ({ id, name: id })),
  }

  const ctx = {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'webServer') return webServer
      return undefined
    },
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    inject(names, callback) {
      if (names.includes('webServer')) callback(ctx)
      return () => {}
    },
    webServer,
    sessionProjections: {
      register: async () => ({ dispose: async () => {} }),
    },
  }

  apply(ctx)

  return {
    routes,
    calls,
    async config(body = {}) {
      let status = 0
      let text = ''
      const response = {
        set statusCode(value) { status = value },
        get statusCode() { return status },
        setHeader() {},
        end(value) { text = value },
      }
      await routes[0].handler({
        url: '/api/token-cost/config',
        method: 'GET',
        headers: { origin: 'http://127.0.0.1:49920' },
        ...body,
      }, response)
      return { status, json: JSON.parse(text) }
    },
    dispose() {
      for (const dispose of disposers.reverse()) dispose()
      globalThis.fetch = originalFetch
    },
  }
}

test('the config route prices the live DSH model list and exposes provenance', async () => {
  const models = ['gpt-configured-live', 'gpt-configured-unpriced']
  const host = createHost(models)
  try {
    const forbidden = await host.config({ headers: { origin: 'https://evil.example' } })
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.json.ok, false)

    const { status, json } = await host.config()
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.pricing.source, 'models.dev')
    assert.equal(json.pricing.total, 2)
    assert.equal(json.pricing.live, 1)
    assert.equal(json.pricing.missing, 1)
    assert.equal(json.pricing.routes[0].priceSource, 'models.dev')
    assert.equal(json.pricing.routes[0].matchedProvider, 'openai')
    assert.equal(json.pricing.routes[1].priceSource, null)
    assert.deepEqual(json.prices['test-gateway/gpt-configured-live'], {
      input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    })
    assert.equal(json.prices['test-gateway/gpt-configured-unpriced'], undefined)
    assert.equal(json.pricing.fetchedAt === null, false)
    assert.equal(json.pricing.error, null)
    // The configured list, not a hard-coded table, drove the live lookup.
    const priceCalls = host.calls.filter(call => call.url === MODELS_DEV_URL)
    assert.equal(priceCalls.length, 1)

    // Adding a model to the live DSH registry is picked up without a code
    // change: the next request sees it and forces one revalidation because
    // the previous list still had an unpriced entry.
    models.push('gpt-added-later')
    const next = await host.config()
    assert.equal(next.status, 200)
    assert.equal(next.json.pricing.total, 3)
    assert.equal(next.json.pricing.live, 2)
    assert.deepEqual(next.json.prices['test-gateway/gpt-added-later'], {
      input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5,
    })
    assert.equal(host.calls.filter(call => call.url === MODELS_DEV_URL).length, 2)
  } finally {
    host.dispose()
  }
})
