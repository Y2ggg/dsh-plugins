/**
 * Live pricing for the model list configured in DeepSeek Harness.
 *
 * DSH already knows which provider routes and model ids are configured. This
 * module turns that list into exact price lookups against the public models.dev
 * catalog. The checked-in `prices.json` remains the offline fallback and the
 * source of the few curated prices models.dev cannot represent (notably the
 * text-input/image-output split for image models).
 *
 * Matching is deliberately narrow: an exact model id in the official vendor's
 * models.dev provider, or a removal of a well-known reasoning-variant suffix
 * (`-thinking`, `-high`, ...). A name that merely starts with a known model id
 * is never priced as that model.
 */

/** The catalog covers every model type, including image models. */
export const MODELS_DEV_URL = 'https://models.dev/api.json?type=all'

/** Human-readable name recorded in the route payload. */
export const MODELS_DEV_NAME = 'models.dev'

/**
 * Model families whose official list price lives under one vendor's models.dev
 * provider. A custom DSH route name (for example a gateway called
 * `company-gpt`) must not decide which vendor price applies.
 */
const VENDOR_RULES = [
  { match: /^(?:gpt(?:-|$)|chatgpt-|codex-|sora-|dall-e|whisper|tts-|o[1-4](?:-|$)|text-embedding-)/i, providers: ['openai'] },
  { match: /^claude-/i, providers: ['anthropic'] },
  { match: /^(?:gemini|gemma|imagen|veo|lyria|nano-banana)/i, providers: ['google'] },
  { match: /^deepseek(?:-|$)/, providers: ['deepseek'] },
  { match: /^grok/i, providers: ['xai'] },
  { match: /^(?:mistral|magistral|ministral|codestral|devstral|pixtral|voxtral|open-mistral|open-mixtral)/i, providers: ['mistral'] },
  { match: /^kimi/i, providers: ['moonshotai', 'moonshotai-cn'] },
  { match: /^(?:glm|zai)-/i, providers: ['zai', 'zai-coding-cn'] },
  { match: /^minimax/i, providers: ['minimax', 'minimax-cn'] },
  { match: /^qwen/i, providers: ['alibaba'] },
  { match: /^cohere-|^command/i, providers: ['cohere'] },
  { match: /^nova-/i, providers: ['amazon'] },
  { match: /^(?:phi-|mai-)/i, providers: ['microsoft'] },
  { match: /^llama/i, providers: ['meta'] },
  { match: /^seed-|^doubao/i, providers: ['bytedance-seed'] },
  { match: /^nemotron/i, providers: ['nvidia'] },
  { match: /^solar-/i, providers: ['upstage'] },
  { match: /^sonar/i, providers: ['perplexity'] },
  { match: /^jamba/i, providers: ['ai21'] },
]

/**
 * Suffixes used by gateways for reasoning-effort/thinking variants of one
 * model. They do not name a different model with a different list price.
 */
const VARIANT_SUFFIXES = ['-thinking', '-xhigh', '-medium', '-minimal', '-high', '-low', '-max']

/** The most suffixes stripped from one id; keeps the lookup bounded. */
const MAX_VARIANT_STRIPS = 3

/** @param value - candidate value. @returns whether it is a non-array object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param value - number candidate. @returns a finite non-negative number, or undefined. */
function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Normalize either this plugin's price shape or models.dev's snake_case cost.
 * @param raw - untrusted model cost record.
 * @returns USD per 1M tokens, or undefined when input/output are missing.
 */
export function normalizePrice(raw) {
  if (!isRecord(raw)) return undefined
  const input = finiteNonNegative(raw.input)
  const output = finiteNonNegative(raw.output)
  if (input === undefined || output === undefined) return undefined
  return {
    input,
    output,
    cacheRead: finiteNonNegative(raw.cacheRead ?? raw.cache_read) ?? 0,
    cacheWrite: finiteNonNegative(raw.cacheWrite ?? raw.cache_write) ?? 0,
  }
}

/**
 * Retain only providers/models usable for exact price lookup from models.dev.
 * The full API payload is several megabytes of capabilities; keeping only cost
 * rows avoids retaining that irrelevant data in memory.
 * @param payload - parsed models.dev `/api.json` response.
 * @returns provider id → model id → price + provenance.
 */
export function normalizeModelsDevCatalog(payload) {
  const catalog = new Map()
  if (!isRecord(payload)) return catalog
  for (const [providerId, provider] of Object.entries(payload)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue
    const models = new Map()
    const modelsByLowerId = new Map()
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (!isRecord(model)) continue
      const price = normalizePrice(model.cost)
      if (price === undefined) continue
      const entry = {
        ...price,
        lastUpdated: typeof model.last_updated === 'string' ? model.last_updated : null,
      }
      models.set(modelId, entry)
      modelsByLowerId.set(modelId.toLowerCase(), { modelId, entry })
    }
    if (models.size === 0) continue
    catalog.set(providerId, {
      models,
      modelsByLowerId,
      doc: typeof provider.doc === 'string' && provider.doc !== '' ? provider.doc : null,
    })
  }
  return catalog
}

/**
 * models.dev provider ids that carry the official price for a model family.
 * @param model - configured model id.
 * @returns provider ids in preference order.
 */
export function vendorProvidersFor(model) {
  const providers = []
  for (const rule of VENDOR_RULES) {
    if (!rule.match.test(model)) continue
    for (const provider of rule.providers) {
      if (!providers.includes(provider)) providers.push(provider)
    }
  }
  return providers
}

/**
 * Exact id followed by its known reasoning-variant base ids.
 * @param model - configured model id.
 * @returns ids to try in preference order.
 */
export function modelVariants(model) {
  const variants = [model]
  let current = model
  for (let strip = 0; strip < MAX_VARIANT_STRIPS; strip += 1) {
    const lower = current.toLowerCase()
    const suffix = VARIANT_SUFFIXES.find(candidate => lower.length > candidate.length && lower.endsWith(candidate))
    if (suffix === undefined) break
    current = current.slice(0, -suffix.length)
    if (!variants.includes(current)) variants.push(current)
  }
  return variants
}

/**
 * Find a live price for one configured route.
 *
 * The vendor implied by the model id is searched first. The configured route
 * name is only a fallback (for example a user explicitly configuring a route
 * that models.dev lists under that same id). Known reasoning suffix variants
 * may supply the price of their exact base model; arbitrary prefixes never do.
 *
 * @param catalog - normalized models.dev catalog.
 * @param provider - DSH provider route id.
 * @param model - configured model id.
 * @returns price match with provenance, or undefined.
 */
export function lookupLivePrice(catalog, provider, model) {
  if (!(catalog instanceof Map) || typeof model !== 'string' || model === '') return undefined
  const providerOrder = vendorProvidersFor(model)
  if (typeof provider === 'string' && provider !== '' && !providerOrder.includes(provider)) {
    providerOrder.push(provider)
  }
  const variants = modelVariants(model)
  for (const providerId of providerOrder) {
    const record = catalog.get(providerId)
    if (record === undefined) continue
    for (const candidate of variants) {
      let matchedModel = candidate
      let match = record.models.get(candidate)
      if (match === undefined && record.modelsByLowerId instanceof Map) {
        const keyed = record.modelsByLowerId.get(candidate.toLowerCase())
        if (keyed !== undefined) {
          matchedModel = keyed.modelId
          match = keyed.entry
        }
      }
      if (match === undefined) continue
      const encodedProvider = encodeURIComponent(providerId)
      const encodedModel = encodeURIComponent(matchedModel)
      return {
        price: {
          input: match.input,
          output: match.output,
          cacheRead: match.cacheRead,
          cacheWrite: match.cacheWrite,
        },
        provider: providerId,
        model: matchedModel,
        lastUpdated: match.lastUpdated,
        sourceUrl: record.doc ?? `https://models.dev/${encodedProvider}/${encodedModel}`,
        viaVariant: matchedModel.toLowerCase() !== model.toLowerCase(),
      }
    }
  }
  return undefined
}

/**
 * A snapshot price is provider-qualified when that key exists, else model-wide.
 * @param prices - normalized snapshot model → price map, keyed in lower case.
 * @param provider - DSH provider route id.
 * @param model - configured model id.
 * @returns a price or undefined.
 */
function snapshotPriceFor(prices, provider, model) {
  return prices[`${provider}/${model}`.toLowerCase()] ?? prices[model.toLowerCase()]
}

/**
 * Build the Client-facing price index for the current DSH model list.
 *
 * Starts with every snapshot row (older routes in durable session logs may no
 * longer be configured), then adds a provider-qualified live price for each
 * configured route. A qualified key wins in the Client's existing lookup,
 * without disturbing another route that happens to use the same model id.
 *
 * @param configured - `{ provider, model }` pairs from the live DSH registry.
 * @param snapshotModels - checked-in price table.
 * @param catalog - normalized models.dev catalog, when available.
 * @returns prices map, per-route provenance, and counts.
 */
export function resolveConfiguredPrices(configured, snapshotModels, catalog) {
  const normalizedSnapshot = {}
  const snapshotByLowerKey = {}
  for (const [key, raw] of Object.entries(snapshotModels ?? {})) {
    const price = normalizePrice(raw)
    if (price !== undefined) {
      normalizedSnapshot[key] = price
      snapshotByLowerKey[key.toLowerCase()] = price
    }
  }
  const prices = { ...normalizedSnapshot }
  const routes = []
  const seen = new Set()
  let live = 0
  let snapshot = 0
  let missing = 0
  for (const candidate of configured ?? []) {
    const provider = typeof candidate?.provider === 'string' ? candidate.provider : ''
    const model = typeof candidate?.model === 'string' ? candidate.model : ''
    if (provider === '' || model === '') continue
    const routeId = `${provider}\u0000${model}`
    if (seen.has(routeId)) continue
    seen.add(routeId)
    const found = lookupLivePrice(catalog, provider, model)
    if (found !== undefined) {
      prices[`${provider}/${model}`] = found.price
      live += 1
      routes.push({
        provider,
        model,
        priceSource: MODELS_DEV_NAME,
        matchedProvider: found.provider,
        matchedModel: found.model,
        viaVariant: found.viaVariant,
        lastUpdated: found.lastUpdated,
        sourceUrl: found.sourceUrl,
      })
      continue
    }
    const fallback = snapshotPriceFor(snapshotByLowerKey, provider, model)
    if (fallback !== undefined) snapshot += 1
    else missing += 1
    routes.push({
      provider,
      model,
      priceSource: fallback === undefined ? null : 'built-in',
      matchedProvider: null,
      matchedModel: null,
      viaVariant: false,
      lastUpdated: null,
      sourceUrl: null,
    })
  }
  return {
    prices,
    routes,
    stats: { total: routes.length, live, snapshot, missing },
  }
}
