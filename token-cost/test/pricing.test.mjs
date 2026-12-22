import assert from 'node:assert/strict'
import test from 'node:test'

import {
  lookupLivePrice,
  modelVariants,
  normalizeModelsDevCatalog,
  normalizePrice,
  resolveConfiguredPrices,
  vendorProvidersFor,
} from '../pricing.js'

const priced = (input, output, cacheRead = 0, cacheWrite = 0) => ({
  input, output, cacheRead, cacheWrite,
})

test('normalizes models.dev snake_case and plugin camelCase prices', () => {
  assert.deepEqual(
    normalizePrice({ input: 8, output: 40, cache_read: 0.4, cache_write: 10 }),
    priced(8, 40, 0.4, 10),
  )
  assert.deepEqual(normalizePrice(priced(1, 5, 0.1, 1.25)), priced(1, 5, 0.1, 1.25))
  assert.deepEqual(normalizePrice({ input: 0, output: 0 }), priced(0, 0))
  assert.equal(normalizePrice({ input: 1 }), undefined)
  assert.equal(normalizePrice({ output: 1 }), undefined)
  assert.equal(normalizePrice({ input: '1', output: 2 }), undefined)
  assert.equal(normalizePrice(null), undefined)
})

test('catalog normalization keeps priced models and drops capability-only records', () => {
  const catalog = normalizeModelsDevCatalog({
    openai: {
      doc: 'https://developers.openai.com/api/docs/pricing',
      models: {
        'gpt-test': {
          cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
          last_updated: '2026-12-11',
        },
        'image-without-price': { modalities: { output: ['image'] } },
      },
    },
    empty: { models: { 'no-cost': {} } },
  })
  assert.equal(catalog.size, 1)
  assert.equal(catalog.get('openai').models.size, 1)
  assert.deepEqual(catalog.get('openai').models.get('gpt-test'), {
    ...priced(8, 40, 0.4, 10),
    lastUpdated: '2026-12-11',
  })
  assert.equal(catalog.get('openai').doc, 'https://developers.openai.com/api/docs/pricing')
})

test('custom route names use the model family official vendor price', () => {
  const catalog = normalizeModelsDevCatalog({
    openai: { models: { 'gpt-test': { cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 } } } },
    reseller: { models: { 'gpt-test': { cost: { input: 0.1, output: 0.2 } } } },
  })
  assert.deepEqual(vendorProvidersFor('gpt-test'), ['openai'])
  const match = lookupLivePrice(catalog, 'my-custom-gateway', 'gpt-test')
  assert.equal(match.provider, 'openai')
  assert.equal(match.price.input, 8)
  assert.equal(match.price.output, 40)
})

test('a configured provider id is a fallback when no family vendor is known', () => {
  const catalog = normalizeModelsDevCatalog({
    'my-provider': { models: { 'custom-model': { cost: { input: 1, output: 2 } } } },
  })
  const match = lookupLivePrice(catalog, 'my-provider', 'custom-model')
  assert.equal(match.provider, 'my-provider')
  assert.equal(match.price.input, 1)
})

test('reasoning-variant suffixes resolve only to their explicit base model', () => {
  assert.deepEqual(modelVariants('claude-opus-5-5-thinking'), ['claude-opus-5-5-thinking', 'claude-opus-5-5'])
  assert.deepEqual(modelVariants('gemini-4-argon-high'), ['gemini-4-argon-high', 'gemini-4-argon'])
  assert.deepEqual(modelVariants('gpt-6.2-astra-thinking-high'), [
    'gpt-6.2-astra-thinking-high',
    'gpt-6.2-astra-thinking',
    'gpt-6.2-astra',
  ])
  const catalog = normalizeModelsDevCatalog({
    anthropic: { models: { 'claude-opus-5-5': { cost: { input: 4, output: 20 } } } },
    openai: { models: { 'gpt-6.2-astra': { cost: { input: 8, output: 40 } } } },
  })
  const match = lookupLivePrice(catalog, 'gateway', 'claude-opus-5-5-thinking')
  assert.equal(match.model, 'claude-opus-5-5')
  assert.equal(match.viaVariant, true)
  assert.equal(match.price.input, 4)

  // No prefix guessing: a different model whose name merely starts with a
  // priced id must stay unpriced.
  const result = resolveConfiguredPrices(
    [{ provider: 'gateway', model: 'gpt-6.2-astra-preview' }],
    {},
    catalog,
  )
  assert.equal(result.stats.missing, 1)
  assert.equal(result.routes[0].priceSource, null)
  assert.equal(result.prices['gateway/gpt-6.2-astra-preview'], undefined)
})

test('live pricing overrides the snapshot and stays provider-qualified', () => {
  const catalog = normalizeModelsDevCatalog({
    google: { models: { 'gemini-test': { cost: { input: 4, output: 20, cache_read: 0.2 } } } },
  })
  const result = resolveConfiguredPrices(
    [{ provider: 'gemini-route', model: 'gemini-test' }],
    { 'gemini-test': priced(2, 10, 0.1) },
    catalog,
  )
  assert.equal(result.stats.live, 1)
  assert.equal(result.prices['gemini-route/gemini-test'].input, 4)
  assert.equal(result.prices['gemini-test'].input, 2)
  assert.equal(result.routes[0].priceSource, 'models.dev')
  assert.equal(result.routes[0].matchedProvider, 'google')
})

test('model-id lookup is case-insensitive like the client index', () => {
  const catalog = normalizeModelsDevCatalog({
    openai: { models: { 'GPT-Case-Test': { cost: { input: 1, output: 2 } } } },
  })
  const match = lookupLivePrice(catalog, 'gateway', 'gpt-case-test')
  assert.equal(match.model, 'GPT-Case-Test')
  assert.equal(match.viaVariant, false)

  const result = resolveConfiguredPrices(
    [{ provider: 'Gateway', model: 'Gpt-Snapshot-Test' }],
    { 'gpt-snapshot-test': priced(3, 4) },
    new Map(),
  )
  assert.equal(result.stats.snapshot, 1)
  assert.equal(result.routes[0].priceSource, 'built-in')
})

test('snapshot fallback and provider-qualified snapshot precedence', () => {
  const result = resolveConfiguredPrices(
    [
      { provider: 'route-a', model: 'gpt-image-test' },
      { provider: 'route-b', model: 'gpt-image-test' },
    ],
    {
      'gpt-image-test': priced(5, 30, 1.25),
      'route-b/gpt-image-test': priced(6, 31, 2),
    },
    new Map(),
  )
  assert.deepEqual(result.stats, { total: 2, live: 0, snapshot: 2, missing: 0 })
  assert.equal(result.prices['route-a/gpt-image-test'], undefined)
  assert.equal(result.prices['route-b/gpt-image-test'].input, 6)
  assert.equal(result.routes[0].priceSource, 'built-in')
  assert.equal(result.routes[1].priceSource, 'built-in')
})

test('finishes missing routes without borrowing a price, and de-duplicates routes', () => {
  const result = resolveConfiguredPrices(
    [
      { provider: 'gateway', model: 'gpt-6' },
      { provider: 'gateway', model: 'gpt-6' },
      { provider: '', model: 'gpt-6' },
    ],
    { 'gpt-6-astra': priced(10, 50) },
    new Map(),
  )
  assert.deepEqual(result.stats, { total: 1, live: 0, snapshot: 0, missing: 1 })
  assert.equal(result.routes.length, 1)
  assert.equal(result.routes[0].priceSource, null)
  assert.equal(result.prices['gateway/gpt-6'], undefined)
})
