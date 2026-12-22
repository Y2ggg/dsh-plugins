/**
 * Client half of `@william-yang/dsh-token-cost`.
 *
 * Two slot contributions, both reading the Host's `tokenCostUsage` Session
 * projection:
 *
 * - `conversation.chat.assistant-actions` — one amount pill in the completed
 *   Turn's icon row, right beside the shipped token-usage pill. Click opens a
 *   per-bucket breakdown of exactly that Turn.
 * - `conversation.composer.dock` — one whole-session amount pill beside the
 *   shipped session token pill, with a per-model breakdown.
 *
 * Money is computed from the Host-served USD price table and the weekly
 * USD→CNY rate. The Host route is the only network dependency; when it is
 * unavailable the pills keep working from a small built-in table and the
 * default rate, and say so.
 */
window.__ModuleLoader__.load({
  id: '@william-yang/dsh-token-cost',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React

    /** Locale namespace owned by this plugin. */
    const NS = 'local.tokenCost'

    /** Host route that serves prices and the exchange rate. */
    const CONFIG_PATH = '/api/token-cost/config'

    /** Re-read Host config so a changed DSH model list shows up without a refresh. */
    const CONFIG_POLL_MS = 5 * 60 * 1000

    /** Used only until the Host answers, or when it never does. */
    const FALLBACK_RATE = 6.7
    const FALLBACK_PRICES = {
      // The models this profile actually routes. Official USD list prices per 1M
      // tokens; the Host's price table is authoritative and replaces these.
      'deepseek-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
      'deepseek-v4-pro': { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
      'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
      'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      'gpt-image-2.5-flare': { input: 5, output: 30, cacheRead: 1.25, cacheWrite: 0 },
      'gpt-image-2.5-sunburst': { input: 5, output: 30, cacheRead: 1.25, cacheWrite: 0 },
      'gpt-image-2.6-flare': { input: 5, output: 30, cacheRead: 1.25, cacheWrite: 0 },
      'gpt-image-2.6-sunburst': { input: 5, output: 30, cacheRead: 1.25, cacheWrite: 0 },
      'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
      'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      'claude-opus-5-5-thinking': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      'gemini-4-argon': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
      'gemini-4-argon-high': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
      'gemini-4-carbon': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
      'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
      'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
    }

    /* --------------------------------------------------------------------- *
     * Styles
     * --------------------------------------------------------------------- */

    const STYLE = `
.tc-root{display:inline-flex;min-width:0}
.tc-pill{display:inline-flex;align-items:center;gap:4px;min-width:0;height:calc(28px + var(--dsh-content-font-delta, 0px));padding:6px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px);font-variant-numeric:tabular-nums;line-height:calc(24px + var(--dsh-content-font-delta, 0px));white-space:nowrap;cursor:pointer}
.tc-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary)}
.tc-pill:focus-visible{outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));outline-offset:1px}
.tc-pill[aria-expanded='true']{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary)}
.tc-pill svg{width:calc(15px + var(--dsh-content-font-delta, 0px));height:calc(15px + var(--dsh-content-font-delta, 0px));flex:none}
.tc-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
@media (max-width:480px){.tc-pill{justify-content:center;width:calc(28px + var(--dsh-content-font-delta, 0px));padding:6px}.tc-label{display:none}}
.tc-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(300px, calc(100vw - 24px));max-width:min(440px, calc(100vw - 24px));padding:16px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default;max-height:calc(100dvh - 24px);overflow-x:hidden;overflow-y:auto;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);position-area:none;top:max(12px, var(--dsh-frame-overlay-top, 12px));bottom:calc(anchor(top) + 8px);left:max(12px, anchor(left));right:12px;height:fit-content;align-self:end;justify-self:start;margin:0;position-try-fallbacks:--tc-panel-below}
@position-try --tc-panel-below{top:calc(anchor(bottom) + 8px);bottom:auto;left:max(12px, anchor(left));right:12px;align-self:start}
.tc-title{display:flex;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}
.tc-titleLabel{display:inline-flex;align-items:center;gap:6px;min-width:0}
.tc-titleLabel svg{width:14px;height:14px;flex:none}
.tc-titleValue{font-variant-numeric:tabular-nums}
.tc-rule{margin-bottom:10px;border-top:.5px solid var(--dsw-alias-border-l2)}
.tc-details{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;color:var(--dsw-alias-label-tertiary)}
.tc-details dt,.tc-details dd{min-width:0;margin:0;overflow-wrap:anywhere}
.tc-details dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right;overflow-wrap:anywhere}
.tc-details .tc-route{color:var(--dsw-alias-label-secondary)}
.tc-details .tc-strong{color:var(--dsw-alias-label-primary);font-weight:500}
.tc-note{margin-top:12px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:17px}
.tc-note+.tc-note{margin-top:4px;padding-top:0;border-top:0}
`

    /* --------------------------------------------------------------------- *
     * Locale
     * --------------------------------------------------------------------- */

    const zh = {
      'turn.aria': '本轮费用 {amount}，点击查看明细',
      'session.aria': '会话费用 {amount}，点击查看明细',
      'turn.title': '本轮费用',
      'session.title': '会话费用',
      'row.model': '模型',
      'row.input': '未缓存输入',
      'row.cacheRead': '缓存读取',
      'row.cacheWrite': '缓存写入',
      'row.output': '输出',
      'tokens': '{count} tok',
      'unpriced.routes': '未配置单价：{routes}',
      'note.estimate': '按模型目录单价估算，仅供参考。',
      'price.auto': '已按 DSH 配置的 {total} 个模型获取单价：{live} 个来自 {source}，{snapshot} 个来自内置价目表{missing}。',
      'price.missing': '，{count} 个暂未找到单价',
      'price.updated': '更新于 {date}',
      'price.unavailable': '未能从 {source} 获取模型单价，当前使用内置价目表。',
      'rate': '汇率 1 USD = {rate} CNY',
      'rate.updated': '更新于 {date}',
      'rate.fallback': '汇率暂不可用，按默认值 {rate} 估算。',
    }

    const en = {
      'turn.aria': 'Turn cost {amount}. Open the breakdown.',
      'session.aria': 'Session cost {amount}. Open the breakdown.',
      'turn.title': 'Turn cost',
      'session.title': 'Session cost',
      'row.model': 'Model',
      'row.input': 'Uncached input',
      'row.cacheRead': 'Cache read',
      'row.cacheWrite': 'Cache write',
      'row.output': 'Output',
      'tokens': '{count} tok',
      'unpriced.routes': 'No price configured: {routes}',
      'note.estimate': 'Estimated from catalog prices; for reference only.',
      'price.auto': 'Checked {total} models configured in DSH: {live} priced from {source}, {snapshot} from the built-in table{missing}.',
      'price.missing': '; {count} without a price',
      'price.updated': 'Updated {date}',
      'price.unavailable': 'Could not fetch model prices from {source}; using the built-in table.',
      'rate': 'Rate 1 USD = {rate} CNY',
      'rate.updated': 'Updated {date}',
      'rate.fallback': 'Rate unavailable; estimating at the default {rate}.',
    }

    /* --------------------------------------------------------------------- *
     * Config store (prices + exchange rate)
     * --------------------------------------------------------------------- */

    /** Minimal observable; slot renderers read it through useSyncExternalStore. */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(next) {
          if (Object.is(next, value)) return
          value = next
          for (const listener of [...listeners]) listener()
        },
      }
    }

    const configStore = createStore({
      ready: false,
      error: null,
      rate: FALLBACK_RATE,
      rateAt: null,
      rateSource: 'fallback',
      rateStale: true,
      prices: FALLBACK_PRICES,
      pricesSource: 'built-in',
      pricing: null,
      loadedAt: 0,
    })

    let configPromise = null
    let configAttemptedAt = 0

    /** @returns {number | undefined} a finite non-negative number. */
    function finiteNonNegative(value) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
    }

    /** @returns {number | undefined} a finite positive number. */
    function finitePositive(value) {
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
    }

    /** Fetch the Host-served prices and rate once, falling back on any failure. */
    async function loadConfig() {
      try {
        const response = await fetch(new URL(CONFIG_PATH, window.location.href).toString(), {
          headers: { 'x-token-cost': '1' },
          credentials: 'same-origin',
          cache: 'no-store',
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const payload = await response.json()
        if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
          throw new Error('invalid config payload')
        }
        const prices = payload.prices !== null && typeof payload.prices === 'object' && !Array.isArray(payload.prices)
          ? payload.prices
          : FALLBACK_PRICES
        configStore.set({
          ready: true,
          error: null,
          loadedAt: Date.now(),
          rate: finitePositive(payload.rate) ?? FALLBACK_RATE,
          rateAt: typeof payload.rateAt === 'string' ? payload.rateAt : null,
          rateSource: typeof payload.rateSource === 'string' ? payload.rateSource : 'fallback',
          rateStale: payload.rateStale !== false,
          prices,
          pricesSource: typeof payload.pricesSource === 'string' ? payload.pricesSource : '',
          pricing: payload.pricing !== null && typeof payload.pricing === 'object'
            && !Array.isArray(payload.pricing) ? payload.pricing : null,
        })
      } catch (error) {
        configStore.set({
          ...configStore.getSnapshot(),
          ready: true,
          error: error instanceof Error ? error.message : String(error),
          loadedAt: Date.now(),
        })
      }
    }

    /** Start the one config request, re-reading every five minutes and retrying failures sooner. */
    function ensureConfig() {
      const snapshot = configStore.getSnapshot()
      if (configPromise !== null) return
      const now = Date.now()
      if (snapshot.ready && snapshot.error === null && now - snapshot.loadedAt < CONFIG_POLL_MS) {
        return
      }
      if (now - configAttemptedAt < 60_000) return
      configAttemptedAt = now
      configPromise = loadConfig().finally(() => { configPromise = null })
    }

    /** Subscribe to the config store and start the request on first mount. */
    function useConfig() {
      const snapshot = useSyncExternalStore(configStore.subscribe, configStore.getSnapshot, configStore.getSnapshot)
      useEffect(() => { ensureConfig() }, [])
      return snapshot
    }

    /* --------------------------------------------------------------------- *
     * Price lookup and money formatting
     * --------------------------------------------------------------------- */

    /**
     * Normalize one catalog price row.
     * @param raw - untrusted price value.
     * @returns USD-per-million buckets, or undefined when unusable.
     */
    function normalizePrice(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
      const input = finiteNonNegative(raw.input)
      const output = finiteNonNegative(raw.output)
      if (input === undefined && output === undefined) return undefined
      return {
        input: input ?? 0,
        output: output ?? 0,
        cacheRead: finiteNonNegative(raw.cacheRead) ?? 0,
        cacheWrite: finiteNonNegative(raw.cacheWrite) ?? 0,
      }
    }

    /**
     * Index the price table for exact provider-qualified and model-id lookup.
     * @param prices - model id → price.
     * @returns lookup index.
     */
    function buildPriceIndex(prices) {
      const exact = new Map()
      for (const [rawKey, rawPrice] of Object.entries(prices ?? {})) {
        const key = String(rawKey).trim().toLowerCase()
        const price = normalizePrice(rawPrice)
        if (key === '' || price === undefined) continue
        exact.set(key, price)
      }
      return { exact }
    }

    /**
     * Resolve a route's price from its own explicit entry: provider-qualified
     * (`provider/model` or `provider:model`) first, then the plain model id.
     * There is no family or prefix guessing: a model without an entry has no
     * configured official price, and the caller shows a dash instead of
     * charging another model's rate.
     * @param index - price index.
     * @param provider - DSH provider id.
     * @param model - provider model id.
     * @returns the price, or undefined when the table does not cover it.
     */
    function lookupPrice(index, provider, model) {
      const modelId = String(model ?? '').trim().toLowerCase()
      if (modelId === '') return undefined
      const providerId = String(provider ?? '').trim().toLowerCase()
      return index.exact.get(`${providerId}/${modelId}`)
        ?? index.exact.get(`${providerId}:${modelId}`)
        ?? index.exact.get(modelId)
    }

    /**
     * USD cost of one bucket set under one price.
     * @param price - per-million USD prices.
     * @param buckets - token counts.
     * @returns USD cost.
     */
    function costUsd(price, buckets) {
      return (
        buckets.input * price.input
        + buckets.cacheRead * price.cacheRead
        + buckets.cacheWrite * price.cacheWrite
        + buckets.output * price.output
      ) / 1_000_000
    }

    /**
     * Sum one route map into display rows and totals.
     * @param routes - provider/model → bucket counts.
     * @param index - price index.
     * @param rate - USD→CNY.
     * @returns rows, USD and CNY totals, token total, and priced/unpriced counts.
     */
    function summarizeRoutes(routes, index, rate) {
      const rows = []
      let usd = 0
      let tokens = 0
      let priced = 0
      let unpriced = 0
      for (const route of Object.values(routes ?? {})) {
        const buckets = {
          input: finiteNonNegative(route.input) ?? 0,
          output: finiteNonNegative(route.output) ?? 0,
          cacheRead: finiteNonNegative(route.cacheRead) ?? 0,
          cacheWrite: finiteNonNegative(route.cacheWrite) ?? 0,
        }
        const routeTokens = buckets.input + buckets.output + buckets.cacheRead + buckets.cacheWrite
        if (routeTokens === 0) continue
        tokens += routeTokens
        const price = lookupPrice(index, route.provider, route.model)
        const routeUsd = price === undefined ? 0 : costUsd(price, buckets)
        if (price === undefined) unpriced += 1
        else {
          priced += 1
          usd += routeUsd
        }
        rows.push({
          provider: String(route.provider ?? ''),
          model: String(route.model ?? ''),
          buckets,
          tokens: routeTokens,
          price,
          usd: routeUsd,
          cny: routeUsd * rate,
        })
      }
      rows.sort((left, right) => right.cny - left.cny || right.tokens - left.tokens)
      return { rows, usd, cny: usd * rate, tokens, priced, unpriced }
    }

    /** Strip useless trailing zeros while keeping the requested minimum. */
    function trimZeros(text, minimumDecimals) {
      const [whole, fraction = ''] = text.split('.')
      const trimmed = fraction.replace(/0+$/, '')
      const kept = trimmed.length >= minimumDecimals ? trimmed : fraction.slice(0, minimumDecimals)
      return kept === '' ? whole : `${whole}.${kept}`
    }

    /**
     * Format a CNY amount with enough significant digits for a single Turn.
     * @param value - CNY amount.
     * @returns display text including the ¥ symbol.
     */
    function formatCny(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '¥0.00'
      if (value < 0.000001) return '<¥0.000001'
      const digits = value >= 1 ? 2 : value >= 0.01 ? 4 : value >= 0.0001 ? 5 : 6
      return `¥${trimZeros(value.toFixed(digits), Math.min(digits, 2))}`
    }

    const tokenFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })

    /**
     * Group a token count.
     * @param value - token count.
     * @returns grouped digits.
     */
    function formatTokens(value) {
      return tokenFormatter.format(Math.max(0, Math.trunc(value)))
    }

    /**
     * Format the rate-update instant.
     * @param iso - ISO timestamp.
     * @returns localized date text, or null when absent.
     */
    function formatRateTime(iso) {
      if (typeof iso !== 'string' || iso === '') return null
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return null
      return date.toLocaleString(undefined, {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      })
    }

    /* --------------------------------------------------------------------- *
     * Shared popover behavior and chrome
     * --------------------------------------------------------------------- */

    let popoverSequence = 0

    /**
     * Click-open popover anchored to its trigger; Escape and an outside press
     * close it. The panel is portaled, so both the trigger and panel count as
     * inside.
     * @returns open state, refs, and a unique CSS anchor name.
     */
    function usePopover() {
      const [open, setOpen] = useState(false)
      const rootRef = useRef(null)
      const panelRef = useRef(null)
      const anchorName = useMemo(() => {
        popoverSequence += 1
        return `--tc-cost-${popoverSequence}`
      }, [])
      useEffect(() => {
        if (!open) return undefined
        const closeOnOutside = (event) => {
          const target = event.target
          if (!(target instanceof Node)) return
          if (rootRef.current?.contains(target) === true) return
          if (panelRef.current?.contains(target) === true) return
          setOpen(false)
        }
        const closeOnEscape = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', closeOnOutside, true)
        document.addEventListener('keydown', closeOnEscape)
        return () => {
          document.removeEventListener('pointerdown', closeOnOutside, true)
          document.removeEventListener('keydown', closeOnEscape)
        }
      }, [open])
      return { open, setOpen, rootRef, panelRef, anchorName }
    }

    /** A small ¥ coin, original artwork sized to the icon row. */
    function CurrencyIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        'aria-hidden': true,
        focusable: 'false',
        fill: 'none',
      },
      h('circle', { cx: 8, cy: 8, r: 6.3, stroke: 'currentColor', strokeWidth: 1.25 }),
      h('path', {
        d: 'M5.5 5 8 8.1 10.5 5M8 8.1v3.2M5.9 9.2h4.2M5.9 10.9h4.2',
        stroke: 'currentColor',
        strokeWidth: 1.15,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    /**
     * Render the popover panel shell.
     * @param props - title, headline value, localized copy, and row children.
     * @returns panel element.
     */
    function CostPanel({ title, value, children, notes, panelRef, anchorName }) {
      return h('div', {
        ref: panelRef,
        className: 'tc-panel',
        role: 'dialog',
        'aria-label': title,
        'data-token-cost-panel': '',
        style: { positionAnchor: anchorName },
      },
      h('div', { className: 'tc-title' },
        h('span', { className: 'tc-titleLabel' }, h(CurrencyIcon), title),
        h('span', { className: 'tc-titleValue' }, value)),
      h('div', { className: 'tc-rule', 'aria-hidden': true }),
      h('dl', { className: 'tc-details' }, children),
      ...notes.map((note, index) => h('div', { key: `note-${index}`, className: 'tc-note' }, note)))
    }

    /**
     * Build the note lines shared by both panels.
     * @param detail - summarized routes.
     * @param config - price/rate config.
     * @param t - localized copy.
     * @returns note strings.
     */
    function buildNotes(detail, config, t) {
      const notes = [t('note.estimate')]
      if (detail.unpriced > 0) {
        const missing = detail.rows
          .filter(row => row.price === undefined)
          .map(row => `${row.provider}/${row.model}`)
          .join(', ')
        notes.push(t('unpriced.routes', { routes: missing }))
      }
      const pricing = config.pricing
      const pricingTotal = pricing !== null && typeof pricing === 'object' && !Array.isArray(pricing)
        ? finiteNonNegative(pricing.total) ?? 0 : 0
      if (pricingTotal > 0) {
        if (typeof pricing.fetchedAt === 'string' && pricing.fetchedAt !== '') {
          const missing = finiteNonNegative(pricing.missing) ?? 0
          const updated = formatRateTime(pricing.fetchedAt)
          notes.push([
            t('price.auto', {
              total: formatTokens(pricingTotal),
              live: formatTokens(finiteNonNegative(pricing.live) ?? 0),
              snapshot: formatTokens(finiteNonNegative(pricing.snapshot) ?? 0),
              source: typeof pricing.source === 'string' && pricing.source !== '' ? pricing.source : 'models.dev',
              missing: missing > 0 ? t('price.missing', { count: formatTokens(missing) }) : '',
            }),
            updated === null ? null : t('price.updated', { date: updated }),
          ].filter(part => part !== null).join(' · '))
        } else if (typeof pricing.error === 'string' && pricing.error !== '') {
          notes.push(t('price.unavailable', {
            source: typeof pricing.source === 'string' && pricing.source !== '' ? pricing.source : 'models.dev',
          }))
        }
      }
      if (config.rateSource === 'fallback') {
        notes.push(t('rate.fallback', { rate: config.rate.toFixed(4) }))
      } else {
        const updated = formatRateTime(config.rateAt)
        notes.push([
          t('rate', { rate: config.rate.toFixed(4) }),
          updated === null ? null : t('rate.updated', { date: updated }),
        ].filter(part => part !== null).join(' · '))
      }
      return notes
    }

    /**
     * Render one amount trigger plus, while open, its portaled detail panel.
     * @param props - amount text, titles, popover state, and panel element.
     * @returns trigger and optional panel.
     */
    function CostTrigger({ id, amount, title, popover, panel }) {
      return h('span', {
        ref: popover.rootRef,
        className: 'tc-root',
        style: { anchorName: popover.anchorName },
        'data-token-cost': id,
      },
      h('button', {
        type: 'button',
        className: 'tc-pill',
        'aria-haspopup': 'dialog',
        'aria-expanded': popover.open,
        'aria-label': title,
        title,
        onClick: () => { popover.setOpen(!popover.open) },
      },
      h(CurrencyIcon),
      h('span', { className: 'tc-label' }, amount)),
      popover.open ? createPortal(panel, document.body) : null)
    }

    /**
     * One bucket row pair for a route.
     * @param key - bucket field.
     * @param row - summarized route.
     * @param rate - USD→CNY.
     * @param t - localized copy.
     * @param prefix - key prefix that makes the pair unique in its list.
     * @returns dt/dd pair as an array.
     */
    function bucketCells(key, row, rate, t, prefix) {
      const tokens = row.buckets[key]
      if (tokens === 0) return []
      const suffix = row.price === undefined
        ? '--'
        : formatCny((tokens * row.price[key] / 1_000_000) * rate)
      return [
        h('dt', { key: `${prefix}-${key}-label` }, t(`row.${key}`)),
        h('dd', { key: `${prefix}-${key}-value` }, `${t('tokens', { count: formatTokens(tokens) })} · ${suffix}`),
      ]
    }

    /** messageId → turn index per projection snapshot; one WeakMap entry per publication. */
    const turnIndexCache = new WeakMap()

    /**
     * Find the Turn whose closing assistant message is `messageId`. Current
     * Hosts publish the id inside each Turn entry; the legacy top-level map is
     * still read so a page refreshed before the Host restarts keeps working.
     * @param view - projection wire value.
     * @param messageId - finalized assistant message id.
     * @returns the owning turn, or undefined.
     */
    function turnOfMessage(view, messageId) {
      if (view !== null && view !== undefined && typeof view === 'object') {
        let index = turnIndexCache.get(view)
        if (index === undefined) {
          index = new Map()
          const turns = view.turns
          if (turns !== null && turns !== undefined && typeof turns === 'object') {
            for (const [turn, entry] of Object.entries(turns)) {
              if (typeof entry?.messageId === 'string') index.set(entry.messageId, Number(turn))
            }
          }
          turnIndexCache.set(view, index)
        }
        const found = index.get(messageId)
        if (found !== undefined) return found
      }
      const legacy = view?.messages?.[messageId]
      return typeof legacy === 'number' ? legacy : undefined
    }

    /**
     * The amount shown on a trigger: exact total, approximate partial total, or
     * an explicit dash when no contributing route has a price.
     * @param detail - summarized routes.
     * @returns display amount.
     */
    function amountText(detail) {
      if (detail.priced === 0) return '¥--'
      const text = formatCny(detail.cny)
      return detail.unpriced > 0 ? `≈${text}` : text
    }

    /* --------------------------------------------------------------------- *
     * Per-Turn pill
     * --------------------------------------------------------------------- */

    /**
     * Amount for the Turn that produced one finalized assistant message.
     * @param props - owner message id, projection hook, and localized copy.
     * @returns trigger and detail panel, or null for a Turn without billing.
     */
    function TurnCostPill({ messageId, useProjection, t }) {
      const config = useConfig()
      const view = useProjection('tokenCostUsage')
      const priceIndex = useMemo(() => buildPriceIndex(config.prices), [config.prices])
      const turn = useMemo(() => turnOfMessage(view, messageId), [view, messageId])
      const detail = useMemo(() => {
        if (view === undefined || view === null || turn === undefined) return null
        const entry = view.turns?.[String(turn)]
        if (entry === undefined || entry === null) return null
        // Current Hosts wrap a Turn's routes beside its closing message id; a
        // pre-v2 Host published the bare route map, which refresh still accepts.
        return summarizeRoutes(entry.routes ?? entry, priceIndex, config.rate)
      }, [view, turn, priceIndex, config.rate])
      const popover = usePopover()

      if (detail === null || detail.tokens === 0) return null
      const amount = amountText(detail)
      const title = t('turn.aria', { amount })
      const rows = []
      for (const row of detail.rows) {
        const prefix = `${row.provider}/${row.model}`
        rows.push(h('dt', { key: `${prefix}-model` }, t('row.model')))
        rows.push(h('dd', { key: `${prefix}-route`, className: 'tc-route' }, prefix))
        for (const key of ['input', 'cacheRead', 'cacheWrite', 'output']) {
          rows.push(...bucketCells(key, row, config.rate, t, prefix))
        }
      }
      const panel = h(CostPanel, {
        title: t('turn.title'),
        value: amount,
        notes: buildNotes(detail, config, t),
        panelRef: popover.panelRef,
        anchorName: popover.anchorName,
      }, rows)
      return h(CostTrigger, { id: 'turn', amount, title, popover, panel })
    }

    /* --------------------------------------------------------------------- *
     * Whole-session pill
     * --------------------------------------------------------------------- */

    /**
     * Amount for the whole durable Session.
     * @param props - projection hook and localized copy.
     * @returns trigger and detail panel, or null for a Session without billing.
     */
    function SessionCostPill({ useProjection, t }) {
      const config = useConfig()
      const view = useProjection('tokenCostUsage')
      const priceIndex = useMemo(() => buildPriceIndex(config.prices), [config.prices])
      const detail = useMemo(() => {
        if (view === undefined || view === null || view.routes === undefined) return null
        return summarizeRoutes(view.routes, priceIndex, config.rate)
      }, [view, priceIndex, config.rate])
      const popover = usePopover()

      if (detail === null || detail.tokens === 0) return null
      const amount = amountText(detail)
      const title = t('session.aria', { amount })
      const rows = []
      for (const row of detail.rows) {
        const prefix = `${row.provider}/${row.model}`
        const money = row.price === undefined ? '--' : formatCny(row.cny)
        rows.push(h('dt', { key: `${prefix}-model`, className: 'tc-route' }, prefix))
        rows.push(h('dd', {
          key: `${prefix}-amount`,
        }, `${money} · ${t('tokens', { count: formatTokens(row.tokens) })}`))
      }
      const panel = h(CostPanel, {
        title: t('session.title'),
        value: amount,
        notes: buildNotes(detail, config, t),
        panelRef: popover.panelRef,
        anchorName: popover.anchorName,
      }, rows)
      return h(CostTrigger, { id: 'session', amount, title, popover, panel })
    }

    /* --------------------------------------------------------------------- *
     * Plugin
     * --------------------------------------------------------------------- */

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'token-cost: dictionaries')

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-token-cost', '')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'token-cost: styles')

        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'token-cost.turn',
          order: 0,
          locale: NS,
        }, TurnCostPill))

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'token-cost.session',
          order: 2,
          locale: NS,
        }, SessionCostPill))

        // Start the Host request before the first pill mounts; a failure keeps
        // the built-in table and retries on a later mount. Polling lets a page
        // left open pick up a changed DSH model list and refreshed prices.
        ensureConfig()
        ctx.effect(() => {
          const timer = setInterval(() => { ensureConfig() }, CONFIG_POLL_MS)
          timer.unref?.()
          return () => clearInterval(timer)
        }, 'token-cost: config refresh')
      },
    }
  },
})
