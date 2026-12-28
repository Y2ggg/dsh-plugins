/**
 * Host half of `@william-yang/dsh-token-cost`.
 *
 * Three responsibilities:
 *
 * 1. Register the `tokenCostUsage` Session projection. The shipped
 *    `tokenUsage` projection answers how many tokens were billed but discards
 *    the provider/model route, which is exactly what money needs. This unit
 *    folds the same durable events into per-route buckets for the whole log,
 *    per-turn buckets, and a `messageId → turn` index so a per-message pill can
 *    find its own Turn without reading the loaded window.
 * 2. Read the model list the live DSH LLM registry exposes and look it up in
 *    the models.dev public price catalog. The checked-in `prices.json` stays
 *    as the offline fallback; live matches are provider-qualified overrides.
 * 3. Serve `GET /api/token-cost/config`: the resolved USD price table, its
 *    match provenance, plus the current USD→CNY rate. The rate is fetched from
 *    a public exchange-rate API and refreshed weekly by the Host, so the
 *    browser never calls a third party and no CORS/CSP rule can break it.
 *
 * The projection and route are deliberately independent: the pills still work
 * from the projection if the Web server is absent, and the route still answers
 * if the projection is not served.
 */

import { readFileSync, statSync } from 'node:fs'
import {
  MODELS_DEV_NAME,
  MODELS_DEV_URL,
  normalizeModelsDevCatalog,
  resolveConfiguredPrices,
} from './pricing.js'

/** Exact route the Client half reads. */
const ROUTE_PATH = '/api/token-cost/config'

/** Refresh the exchange rate once a week. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/** Check the rate hourly; a normal refresh happens only when the cached rate is a week old. */
const RATE_CHECK_MS = 60 * 60 * 1000

/** Re-read the live model price catalog every six hours. */
const PRICE_CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/** Do not hammer models.dev after a failed attempt. */
const PRICE_RETRY_MS = 10 * 60 * 1000

/** Check whether a price refresh is due once an hour while the Host stays up. */
const PRICE_CHECK_MS = 60 * 60 * 1000

/** A slow catalog endpoint must not hold a config request open indefinitely. */
const PRICE_TIMEOUT_MS = 15_000

/** Used until a public rate is fetched; close to the long-run USD/CNY level. */
const RATE_FALLBACK = 6.7

/** A plausible USD→CNY rate; anything else is a broken or hostile response. */
const RATE_MIN = 3
const RATE_MAX = 20

/** Public, keyless FX providers in preference order. */
const RATE_PROVIDERS = [
  {
    name: 'open.er-api.com',
    url: 'https://open.er-api.com/v6/latest/USD',
    pick: data => data?.rates?.CNY,
  },
  {
    name: 'frankfurter.dev',
    url: 'https://api.frankfurter.dev/v1/latest?from=USD&to=CNY',
    pick: data => data?.rates?.CNY,
  },
]

/** Live exchange-rate facts, mutated in place by the refresher. */
const rateState = {
  rate: RATE_FALLBACK,
  /** Epoch ms of the last successful refresh; null while falling back. */
  at: null,
  /** Provider name of the last successful refresh, or `fallback`. */
  source: 'fallback',
}

/** In-flight refresh shared by the first request and every concurrent reader. */
let rateRefresh = null

/** Last-read `prices.json` value, re-read when its mtime changes. */
const pricesCache = { mtimeMs: -1, value: { models: {}, source: '', generatedAt: '' } }

/** models.dev catalog, fetched for the models the live DSH registry exposes. */
const priceState = {
  catalog: new Map(),
  /** Epoch ms of the last successful refresh (including a 304 validation). */
  fetchedAt: null,
  /** Epoch ms of the last attempt, successful or not. */
  lastAttemptAt: null,
  error: null,
  etag: null,
}

/** In-flight catalog refresh shared by concurrent requests and the timer. */
let priceRefresh = null

/**
 * Last configured model list handled by a config request. A changed list is a
 * reason to retry a still-missing live lookup instead of waiting for the TTL.
 */
let lastConfiguredSignature = null

/**
 * Whether a value is a usable USD→CNY rate.
 * @param value - parsed provider value.
 * @returns true for a finite number in the plausible band.
 */
function usableRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= RATE_MIN && value <= RATE_MAX
}

/**
 * Ask each provider until one yields a usable rate.
 * @returns the rate and the provider that supplied it, or undefined.
 */
async function fetchRate() {
  for (const provider of RATE_PROVIDERS) {
    try {
      const response = await fetch(provider.url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      })
      if (!response.ok) continue
      const data = await response.json()
      const rate = provider.pick(data)
      if (usableRate(rate)) return { rate, source: provider.name }
    } catch {
      // A provider being unreachable never fails the request; the next one runs.
    }
  }
  return undefined
}

/**
 * Refresh the cached rate when it is stale or forced.
 * @param force - refresh even when the cached rate is younger than a week.
 * @returns the rate facts after the attempt (possibly still the fallback).
 */
function ensureRate(force) {
  if (!force && rateState.at !== null && Date.now() - rateState.at < WEEK_MS) {
    return Promise.resolve(rateState)
  }
  if (rateRefresh !== null) return rateRefresh
  rateRefresh = fetchRate()
    .then((found) => {
      if (found !== undefined) {
        rateState.rate = found.rate
        rateState.at = Date.now()
        rateState.source = found.source
      }
      return rateState
    })
    .finally(() => {
      rateRefresh = null
    })
  return rateRefresh
}

/**
 * Read the price table, reusing the parsed value until the file changes.
 * @returns models keyed by catalog model id, plus provenance fields.
 */
function readPrices() {
  const file = new URL('./prices.json', import.meta.url)
  try {
    const stats = statSync(file)
    if (stats.mtimeMs !== pricesCache.mtimeMs) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      pricesCache.value = {
        models: isRecord(parsed?.models) ? parsed.models : {},
        source: typeof parsed?.source === 'string' ? parsed.source : '',
        generatedAt: typeof parsed?.generatedAt === 'string' ? parsed.generatedAt : '',
      }
      pricesCache.mtimeMs = stats.mtimeMs
    }
  } catch (error) {
    console.warn('token-cost: prices.json could not be read:', error)
  }
  return pricesCache.value
}

/* ------------------------------------------------------------------------- *
 * Live model prices for the models configured in DSH
 * ------------------------------------------------------------------------- */

/**
 * @param error - thrown value.
 * @returns a short message suitable for a same-origin diagnostic.
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Stable identity for one discovered model list.
 * @param models - sorted `{ provider, model }` pairs.
 * @returns JSON signature.
 */
function configuredModelSignature(models) {
  return JSON.stringify(models.map(entry => [entry.provider, entry.model]))
}

/**
 * Read the model list DSH actually exposes right now. The public LLM registry
 * is the source of truth: provider profiles, key availability, and catalog
 * changes all appear here without this plugin parsing the user's config file.
 * @param ctx - context that may provide `llm`.
 * @returns configured models and per-provider listing failures.
 */
async function discoverConfiguredModels(ctx) {
  const llm = ctx.get('llm')
  if (llm === undefined || llm === null) return { models: [], failures: [] }

  let providers
  try {
    providers = await llm.listProviders()
  } catch (error) {
    return { models: [], failures: [{ provider: '*', message: errorMessage(error) }] }
  }
  if (!Array.isArray(providers)) return { models: [], failures: [] }

  const outcomes = await Promise.all(providers.map(async (entry) => {
    const provider = typeof entry === 'string' ? entry : entry?.id
    if (typeof provider !== 'string' || provider === '') return { models: [], failure: null }
    try {
      const advertised = await llm.listModels(provider)
      if (!Array.isArray(advertised)) throw new TypeError('listModels did not return an array')
      return {
        models: advertised.flatMap((model) => {
          const id = typeof model === 'string' ? model : model?.id
          return typeof id === 'string' && id !== '' ? [{ provider, model: id }] : []
        }),
        failure: null,
      }
    } catch (error) {
      return { models: [], failure: { provider, message: errorMessage(error) } }
    }
  }))

  const seen = new Set()
  const models = []
  const failures = []
  for (const outcome of outcomes) {
    if (outcome.failure !== null) failures.push(outcome.failure)
    for (const entry of outcome.models) {
      const key = `${entry.provider}\u0000${entry.model}`
      if (seen.has(key)) continue
      seen.add(key)
      models.push(entry)
    }
  }
  models.sort((left, right) => left.provider.localeCompare(right.provider)
    || left.model.localeCompare(right.model))
  return { models, failures }
}

/**
 * Fetch the models.dev catalog, revalidating with its ETag.
 * @returns either a fresh normalized catalog, or an unchanged marker for 304.
 */
async function fetchModelsDevCatalog() {
  const headers = { accept: 'application/json' }
  if (typeof priceState.etag === 'string' && priceState.etag !== '') {
    headers['if-none-match'] = priceState.etag
  }
  const response = await fetch(MODELS_DEV_URL, {
    headers,
    signal: AbortSignal.timeout(PRICE_TIMEOUT_MS),
  })
  if (response.status === 304) {
    if (priceState.catalog.size === 0) throw new Error('models.dev returned 304 before any catalog was loaded')
    return { unchanged: true }
  }
  if (!response.ok) throw new Error(`models.dev returned HTTP ${response.status}`)
  const payload = await response.json()
  const catalog = normalizeModelsDevCatalog(payload)
  if (catalog.size === 0) throw new Error('models.dev returned no usable model prices')
  return { catalog, etag: response.headers.get('etag') }
}

/**
 * Refresh the shared models.dev cache when it is stale or a retry is due.
 * Network failures never reject: the previous catalog (or the checked-in
 * snapshot) keeps serving, with the failure exposed in the config payload.
 * @param force - bypass the TTL/retry guard for an explicit refresh.
 * @returns the current price facts after the attempt.
 */
function ensurePriceCatalog(force) {
  const now = Date.now()
  const fresh = priceState.fetchedAt !== null
    && now - priceState.fetchedAt < PRICE_CATALOG_TTL_MS
  if (fresh && !force) return Promise.resolve(priceState)
  if (priceRefresh !== null) return priceRefresh
  if (!force && priceState.lastAttemptAt !== null
    && now - priceState.lastAttemptAt < PRICE_RETRY_MS) {
    return Promise.resolve(priceState)
  }

  priceState.lastAttemptAt = now
  priceRefresh = fetchModelsDevCatalog()
    .then((result) => {
      if (result.catalog !== undefined) priceState.catalog = result.catalog
      if (typeof result.etag === 'string' && result.etag !== '') priceState.etag = result.etag
      priceState.fetchedAt = Date.now()
      priceState.error = null
      return priceState
    })
    .catch((error) => {
      priceState.error = errorMessage(error)
      return priceState
    })
    .finally(() => {
      priceRefresh = null
    })
  return priceRefresh
}

/**
 * Hourly warm-up check. It consults the live DSH model list first, so the
 * plugin never downloads or expands a price catalog when no model is configured.
 * @param ctx - context that may provide `llm`.
 * @returns resolves after any refresh attempt.
 */
async function refreshModelPricesIfNeeded(ctx) {
  const discovery = await discoverConfiguredModels(ctx)
  if (discovery.models.length === 0) return
  const signature = configuredModelSignature(discovery.models)
  const listChanged = lastConfiguredSignature !== null && signature !== lastConfiguredSignature
  lastConfiguredSignature = signature
  const stale = priceState.fetchedAt === null
    || Date.now() - priceState.fetchedAt >= PRICE_CATALOG_TTL_MS
  if (stale || listChanged) await ensurePriceCatalog(listChanged)
}

/* ------------------------------------------------------------------------- *
 * Session projection: exact per-route token accounting
 * ------------------------------------------------------------------------- */

const ROUTE_SEP = '\u0000'

/** The API uses `provider/model`; the projection keys by an unambiguous pair. */
function routeKeyOf(provider, model) {
  return `${provider}${ROUTE_SEP}${model}`
}

/** Values are counts, so a negative is only ever a defensive clamp. */
function count(value) {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * Whether a value is a plain record.
 * @param value - candidate.
 * @returns true for an object that is not an array.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the last usage sample embedded in a durable assistant stream.
 * Usage chunks are always stored as raw records, never packed into a run.
 * @param stream - compact assistant stream.
 * @returns the last usage sample, when one exists.
 */
function lastStreamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

/**
 * Whether a settled attempt reached its terminal finish chunk.
 *
 * Since DSH 0.4 a finished `assistant/attempt` closes the replacement slot:
 * the step's next attempt adds to the total instead of replacing it. Without
 * this check a failed attempt followed by another settlement would lose the
 * first attempt's provider-reported usage.
 * @param stream - compact assistant stream.
 * @returns whether the last raw chunk of this type is present.
 */
function hasStreamFinish(stream) {
  if (!Array.isArray(stream)) return false
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'finish') return true
  }
  return false
}

/**
 * Detach the four disjoint billing buckets of one provider usage sample.
 * @param usage - provider-reported usage.
 * @returns bucket counts.
 */
function bucketsOf(usage) {
  return {
    input: count(usage?.inputTokens),
    output: count(usage?.outputTokens),
    cacheRead: count(usage?.cacheReadTokens),
    cacheWrite: count(usage?.cacheWriteTokens),
  }
}

/**
 * Route that produced one settled assistant message.
 * @param message - assistant message.
 * @returns provider/model, or undefined for an unattributed message.
 */
function routeOfMessage(message) {
  const source = message?.source
  const provider = typeof source?.provider === 'string' ? source.provider : ''
  const model = typeof source?.model === 'string' ? source.model : ''
  return provider !== '' && model !== '' ? { provider, model } : undefined
}

/**
 * Add or subtract one bucket set from one route map.
 * @param routes - route map keyed by provider/model.
 * @param provider - provider route id.
 * @param model - model id.
 * @param buckets - signed bucket counts.
 * @param sign - 1 to add, -1 to subtract.
 * @returns the same reference when the fold changes nothing.
 */
function shiftRoute(routes, provider, model, buckets, sign) {
  const key = routeKeyOf(provider, model)
  const previous = routes[key]
  if (previous === undefined && sign < 0) return routes
  const next = {
    provider,
    model,
    input: Math.max(0, (previous?.input ?? 0) + sign * buckets.input),
    output: Math.max(0, (previous?.output ?? 0) + sign * buckets.output),
    cacheRead: Math.max(0, (previous?.cacheRead ?? 0) + sign * buckets.cacheRead),
    cacheWrite: Math.max(0, (previous?.cacheWrite ?? 0) + sign * buckets.cacheWrite),
  }
  if (previous !== undefined
    && previous.input === next.input
    && previous.output === next.output
    && previous.cacheRead === next.cacheRead
    && previous.cacheWrite === next.cacheWrite
    && previous.provider === next.provider
    && previous.model === next.model) return routes
  if (next.input === 0 && next.output === 0 && next.cacheRead === 0 && next.cacheWrite === 0) {
    const { [key]: _removed, ...rest } = routes
    return rest
  }
  return { ...routes, [key]: next }
}

/**
 * Add or subtract one bucket set from one Turn's route map.
 * @param turns - turn map keyed by decimal turn number.
 * @param turn - owning turn.
 * @param provider - provider route id.
 * @param model - model id.
 * @param buckets - signed bucket counts.
 * @param sign - 1 to add, -1 to subtract.
 * @returns the same reference when the fold changes nothing.
 */
function shiftTurn(turns, turn, provider, model, buckets, sign) {
  const key = String(turn)
  const current = turns[key]
  const currentRoutes = current?.routes ?? {}
  const nextRoutes = shiftRoute(currentRoutes, provider, model, buckets, sign)
  if (nextRoutes === currentRoutes) return turns
  if (Object.keys(nextRoutes).length === 0) {
    const { [key]: _removed, ...rest } = turns
    return rest
  }
  return { ...turns, [key]: { messageId: current?.messageId ?? null, routes: nextRoutes } }
}

/**
 * Record the newest finalized assistant message of one Turn. Only the closing
 * message renders the per-message actions slot, so one id per Turn is enough
 * and the volume stays proportional to Turns rather than steps.
 * @param turns - turn map.
 * @param turn - owning turn.
 * @param messageId - finalized assistant message id.
 * @returns the same reference when the index already names this message.
 */
function setTurnMessage(turns, turn, messageId) {
  const key = String(turn)
  const current = turns[key]
  if (current?.messageId === messageId) return turns
  if (current === undefined) return { ...turns, [key]: { messageId, routes: {} } }
  return { ...turns, [key]: { ...current, messageId } }
}

/** Wire view cached against the maps it exposes, so header-only changes publish nothing. */
let viewCache = { routes: undefined, turns: undefined, view: undefined }

/**
 * Public wire value: session totals and per-turn totals.
 * @param state - projection state.
 * @returns a reference-stable wire object.
 */
function wireView(state) {
  if (viewCache.routes === state.routes && viewCache.turns === state.turns) return viewCache.view
  const view = { routes: state.routes, turns: state.turns }
  viewCache = { routes: state.routes, turns: state.turns, view }
  return view
}

/**
 * Fold one committed Session event into the token-cost state.
 * @param state - state covering all prior events.
 * @param event - the next committed event.
 * @returns the next state, or the same reference when nothing changed.
 */
function applyFold(state, event) {
  if (event.type === 'request/header') {
    const config = event.data?.header?.config
    const provider = typeof config?.provider === 'string' ? config.provider : ''
    const model = typeof config?.model === 'string' ? config.model : ''
    if (provider === '' || model === '') return state
    if (state.header !== null && state.header.provider === provider && state.header.model === model) return state
    return { ...state, header: { provider, model } }
  }

  if (event.type === 'llm/retry-started') {
    const last = state.last
    if (last === null || last.turn !== event.data?.turn || last.step !== event.data?.step) return state
    // The retried attempt was already billed; clearing the slot makes the new
    // attempt add instead of replace.
    return { ...state, last: null }
  }

  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state

  const data = event.data
  if (!isRecord(data)) return state
  const usage = data.usage ?? lastStreamUsage(data.stream)
  if (!isRecord(usage)) return state
  const route = event.type === 'assistant/message' ? routeOfMessage(data.message) : state.header
  if (route === undefined) return state

  const turn = data.turn
  const step = data.step
  if (typeof turn !== 'number' || typeof step !== 'number') return state
  const buckets = bucketsOf(usage)

  let routes = state.routes
  let turns = state.turns
  const last = state.last
  if (last !== null && last.turn === turn && last.step === step) {
    routes = shiftRoute(routes, last.provider, last.model, last, -1)
    turns = shiftTurn(turns, turn, last.provider, last.model, last, -1)
  }
  routes = shiftRoute(routes, route.provider, route.model, buckets, 1)
  turns = shiftTurn(turns, turn, route.provider, route.model, buckets, 1)

  const messageId = data.message?.id
  if (typeof messageId === 'string' && messageId !== '') turns = setTurnMessage(turns, turn, messageId)

  const nextLast = event.type === 'assistant/attempt' && hasStreamFinish(data.stream)
    ? null
    : { turn, step, provider: route.provider, model: route.model, ...buckets }

  return {
    routes,
    turns,
    header: state.header,
    last: nextLast,
  }
}

/* ------------------------------------------------------------------------- *
 * Projection state validation (checkpoint restore)
 * ------------------------------------------------------------------------- */

/**
 * Validate one persisted route bucket.
 * @param value - candidate.
 * @returns a detached bucket record; throws when malformed.
 */
function parseRoute(value) {
  if (!isRecord(value)) throw new TypeError('token-cost: route is not an object')
  const { provider, model } = value
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    throw new TypeError('token-cost: route has no provider/model')
  }
  return {
    provider,
    model,
    input: count(value.input),
    output: count(value.output),
    cacheRead: count(value.cacheRead),
    cacheWrite: count(value.cacheWrite),
  }
}

/**
 * Validate a route map keyed by provider/model.
 * @param value - candidate.
 * @returns a detached route map.
 */
function parseRouteMap(value) {
  if (!isRecord(value)) return {}
  const result = {}
  for (const [key, entry] of Object.entries(value)) result[key] = parseRoute(entry)
  return result
}

/**
 * Validate the per-turn entry map.
 * @param value - candidate.
 * @returns a detached turn map.
 */
function parseTurnMap(value) {
  if (!isRecord(value)) return {}
  const result = {}
  for (const [turn, entry] of Object.entries(value)) {
    if (!/^\d+$/.test(turn)) throw new TypeError(`token-cost: turn key "${turn}" is not a number`)
    if (!isRecord(entry)) throw new TypeError(`token-cost: turn "${turn}" is not an object`)
    const messageId = entry.messageId
    if (messageId !== undefined && messageId !== null && typeof messageId !== 'string') {
      throw new TypeError(`token-cost: turn "${turn}" has an invalid message id`)
    }
    result[turn] = {
      messageId: typeof messageId === 'string' ? messageId : null,
      routes: parseRouteMap(entry.routes),
    }
  }
  return result
}

/**
 * Validate the projection state read from a checkpoint.
 * @param value - candidate.
 * @returns a detached valid state.
 */
function parseState(value) {
  if (!isRecord(value)) throw new TypeError('token-cost: projection state is not an object')
  const header = value.header === null ? null : parseRoute(value.header)
  const last = value.last === null ? null : (() => {
    const parsed = parseRoute(value.last)
    if (typeof value.last.turn !== 'number' || typeof value.last.step !== 'number') {
      throw new TypeError('token-cost: last sample has no turn/step')
    }
    return { turn: value.last.turn, step: value.last.step, ...parsed }
  })()
  return {
    routes: parseRouteMap(value.routes),
    turns: parseTurnMap(value.turns),
    header,
    last,
  }
}

/** Validate a value without throwing, matching the Zod result shape. */
function safeParseWith(parse) {
  return (value) => {
    try {
      return { success: true, data: parse(value) }
    } catch (error) {
      return { success: false, error }
    }
  }
}

/** Runtime-compatible schema: the registry calls `parse` today and `safeParse` on newer releases. */
const stateSchema = { parse: parseState, safeParse: safeParseWith(parseState) }

/** Runtime-compatible wire schema: the view is built from validated state. */
const viewSchema = { parse: value => value, safeParse: value => ({ success: true, data: value }) }

/** The `tokenCostUsage` Session projection unit. */
export const tokenCostProjection = {
  key: 'tokenCostUsage',
  // v3 adopts DSH 0.4's finished-attempt replacement semantics. Older checkpoints
  // are discarded and recomputed from the durable Session log.
  stateVersion: 3,
  stateSchema,
  init: () => ({ routes: {}, turns: {}, header: null, last: null }),
  apply: applyFold,
  wire: { viewSchema, view: wireView, summary: false },
}

/* ------------------------------------------------------------------------- *
 * HTTP route
 * ------------------------------------------------------------------------- */

/**
 * Send one JSON response.
 * @param response - Node response.
 * @param status - HTTP status code.
 * @param body - JSON-serializable body.
 */
function sendJson(response, status, body) {
  const text = JSON.stringify(body)
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.end(text)
}

/**
 * Whether a request may read the route. Same-origin browser callers and
 * native/local carriers pass; a cross-site page does not.
 * @param ctx - context providing `webServer`.
 * @param request - incoming request.
 * @returns whether the caller may proceed.
 */
function allowedCaller(ctx, request) {
  const origin = request.headers.origin
  if (origin === undefined) return true
  let expected
  let actual
  try {
    expected = new URL(ctx.webServer.getOrigin())
    actual = new URL(origin)
  } catch {
    return false
  }
  if (actual.origin === expected.origin) return true
  if (actual.protocol !== expected.protocol || actual.port !== expected.port) return false
  return isLoopback(actual.hostname) && isLoopback(expected.hostname)
}

/**
 * Whether a hostname names the loopback authority.
 * @param hostname - WHATWG URL hostname, brackets kept for IPv6.
 * @returns true for localhost, ::1, or 127/8.
 */
function isLoopback(hostname) {
  const value = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return value === 'localhost' || value === '::1' || /^127(?:\.\d{1,3}){3}$/.test(value)
}

/**
 * Serve the one Client-facing route.
 * @param ctx - context providing `webServer`.
 * @param request - Node request.
 * @param response - Node response.
 */
async function serveConfig(ctx, request, response) {
  try {
    const url = new URL(request.url ?? '/', 'http://token-cost.invalid')
    if (url.pathname !== ROUTE_PATH) {
      sendJson(response, 404, { ok: false, code: 'not-found', message: 'unknown route' })
      return
    }
    if (request.method !== 'GET') {
      response.setHeader('allow', 'GET')
      sendJson(response, 405, { ok: false, code: 'method-not-allowed', message: 'GET only' })
      return
    }
    if (!allowedCaller(ctx, request)) {
      sendJson(response, 403, { ok: false, code: 'forbidden', message: 'cross-site request refused' })
      return
    }

    const prices = readPrices()
    const rateTask = ensureRate(false)

    const discovery = await discoverConfiguredModels(ctx)
    const signature = configuredModelSignature(discovery.models)
    const listChanged = lastConfiguredSignature !== null && signature !== lastConfiguredSignature
    lastConfiguredSignature = signature

    let resolved = resolveConfiguredPrices(discovery.models, prices.models, priceState.catalog)
    if (discovery.models.length > 0) {
      await ensurePriceCatalog(false)
      resolved = resolveConfiguredPrices(discovery.models, prices.models, priceState.catalog)
      // A new DSH configuration is the one case worth bypassing the six-hour
      // cache: retry a still-missing model once with the latest catalog.
      if (listChanged && resolved.stats.missing > 0) {
        await ensurePriceCatalog(true)
        resolved = resolveConfiguredPrices(discovery.models, prices.models, priceState.catalog)
      }
    }

    await rateTask
    const now = Date.now()
    const generatedAt = rateState.at === null ? now : rateState.at
    sendJson(response, 200, {
      ok: true,
      base: 'USD',
      currency: 'CNY',
      rate: rateState.rate,
      rateAt: rateState.at === null ? null : new Date(rateState.at).toISOString(),
      rateSource: rateState.source,
      // A stale flag covers a week of failed refreshes after one success.
      rateStale: rateState.at === null || now - rateState.at > WEEK_MS,
      nextRefreshAt: new Date(generatedAt + WEEK_MS).toISOString(),
      prices: resolved.prices,
      pricesSource: resolved.stats.live > 0 ? `${prices.source} + ${MODELS_DEV_NAME}` : prices.source,
      pricesGeneratedAt: prices.generatedAt,
      pricing: {
        source: MODELS_DEV_NAME,
        url: MODELS_DEV_URL,
        fetchedAt: priceState.fetchedAt === null ? null : new Date(priceState.fetchedAt).toISOString(),
        stale: priceState.fetchedAt === null || now - priceState.fetchedAt > PRICE_CATALOG_TTL_MS,
        error: priceState.error,
        nextRefreshAt: new Date((priceState.fetchedAt ?? now) + PRICE_CATALOG_TTL_MS).toISOString(),
        ...resolved.stats,
        routes: resolved.routes,
        discoveryFailures: discovery.failures,
      },
    })
  } catch (error) {
    console.warn('token-cost: config request failed:', error)
    sendJson(response, 500, { ok: false, code: 'internal-error', message: 'could not read token-cost config' })
  }
}

/* ------------------------------------------------------------------------- *
 * Plugin entry
 * ------------------------------------------------------------------------- */

export const name = 'token-cost'

/** The projection registry is required; the Web server is mounted optionally below. */
export const inject = ['sessionProjections']

/**
 * Register the projection, the config route, the live model-price lookup, and
 * the weekly rate refresh.
 * @param ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => {
    let disposed = false
    let released = false
    const release = (handle) => {
      if (released) return
      released = true
      void handle.dispose()
    }
    const pending = ctx.sessionProjections.register(tokenCostProjection)
    pending.then((handle) => {
      if (disposed) release(handle)
    }).catch((error) => {
      console.warn('token-cost: tokenCostUsage projection was not registered:', error)
    })
    return () => {
      disposed = true
      void pending.then(release).catch(() => {})
    }
  }, 'token-cost: projection')

  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (request, response) => serveConfig(scoped, request, response),
    }), 'token-cost: config route')

    scoped.effect(() => {
      // Warm from the configured model list now; the hourly check revalidates
      // the six-hour cache while the Host stays up.
      void refreshModelPricesIfNeeded(scoped)
        .catch(error => console.warn('token-cost: model price warm-up failed:', error))
      const timer = setInterval(() => {
        void refreshModelPricesIfNeeded(scoped)
          .catch(error => console.warn('token-cost: model price refresh failed:', error))
      }, PRICE_CHECK_MS)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'token-cost: configured model prices')
  })

  ctx.effect(() => {
    // First activation warms the cache; the hourly check turns it into the
    // weekly refresh even when nobody opens a Session that day.
    void ensureRate(false)
    const timer = setInterval(() => { void ensureRate(false) }, RATE_CHECK_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'token-cost: weekly exchange rate')
}
