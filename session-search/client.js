/**
 * Client half of `@william-yang/dsh-session-search`.
 *
 * - A compact search control at the left of the composer tool row.
 * - Ctrl/Cmd+F opens the same search panel while a Session view is mounted.
 * - Results come from the Host route over the complete Session log, not only
 *   the loaded transcript window; activating one pages history through the
 *   matching event and scrolls its Chat row into view.
 */
window.__ModuleLoader__.load({
  id: '@william-yang/dsh-session-search',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** Locale namespace owned by this plugin. */
    const NS = 'local.sessionSearch'

    /** Shortcut label shown beside the trigger, matching the platform's modifier. */
    const SHORTCUT = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform ?? navigator.userAgent ?? '')
      ? '⌘F'
      : 'Ctrl+F'

    /** Host route that searches one Session log. */
    const ENDPOINT = '/api/session-search/query'

    /** Marker header the Host route requires. */
    const REQUEST_MARKER = 'x-session-search'

    /** Maximum results the Host accepts for one query. */
    const SEARCH_LIMIT = 100

    /** Idle time before a keystroke becomes a request. */
    const DEBOUNCE_MS = 220

    /** How long a jump waits for paged history to render its row. */
    const LOCATE_TIMEOUT_MS = 6000

    /** Polling interval while waiting for a paged row. */
    const LOCATE_INTERVAL_MS = 100

    /** How long the landed row stays highlighted. */
    const FLASH_MS = 6000

    /** Registered name of the keyword highlight in the CSS Custom Highlight API. */
    const KEYWORD_HIGHLIGHT = 'session-search'

    /* --------------------------------------------------------------------- *
     * Styles
     * --------------------------------------------------------------------- */

    const STYLE = `
.ss-trigger{display:inline-flex;align-items:center;justify-content:center;width:calc(28px + var(--dsh-content-font-delta, 0px));height:calc(28px + var(--dsh-content-font-delta, 0px));padding:0;border:0;border-radius:var(--dsw-radius-sm, 8px);background:transparent;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));cursor:pointer}
.ss-trigger:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06));color:var(--dsw-alias-label-secondary)}
.ss-trigger:focus-visible{outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));outline-offset:1px}
.ss-backdrop{position:fixed;inset:0;z-index:1200;overscroll-behavior:contain;display:flex;align-items:flex-start;justify-content:center;padding:min(12vh, 104px) 16px 24px;background:var(--dsw-alias-bg-mask-1, rgba(10,14,20,.22))}
.ss-panel{display:flex;flex-direction:column;width:min(680px, 100%);max-height:min(72vh, 720px);max-height:min(72dvh, 720px);box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12));border-radius:var(--dsw-radius-lg, 16px);background:var(--dsw-alias-bg-layer-1, #fff);box-shadow:var(--dsw-elevation-panel, var(--dsw-elevation-prominent, 0 18px 48px rgba(0,0,0,.24)));overflow:hidden;color:var(--dsw-alias-label-primary, #111);font-size:var(--dsh-content-font-size, 14px);line-height:20px}
.ss-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:.5px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12))}
.ss-icon{display:inline-flex;flex:none;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.ss-input{flex:1;min-width:0;height:24px;padding:0;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:calc(var(--dsh-content-font-size, 14px) + 1px);line-height:24px}
.ss-input::placeholder{color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.ss-scope{display:inline-flex;flex:none;gap:2px;padding:2px;border-radius:8px;background:var(--dsw-alias-bg-layer-2, rgba(0,0,0,.05))}
.ss-scopeBtn{height:24px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:calc(var(--dsh-content-font-size, 14px) - 2px);line-height:24px;cursor:pointer}
.ss-scopeBtn[aria-pressed='true']{background:var(--dsw-alias-bg-layer-1, #fff);color:var(--dsw-alias-label-primary);font-weight:500;box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2, rgba(0,0,0,.18))}
.ss-scopeBtn:focus-visible{outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));outline-offset:0}
.ss-close{display:inline-flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));cursor:pointer}
.ss-close:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06));color:var(--dsw-alias-label-secondary)}
.ss-body{flex:1;min-height:96px;overflow-y:auto;overscroll-behavior:contain;padding:6px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2, rgba(0,0,0,.2));--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2, rgba(0,0,0,.3))}
.ss-item{display:block;width:100%;box-sizing:border-box;margin:0;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ss-item:hover,.ss-item[data-selected='true']{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))}
.ss-item:focus-visible{outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));outline-offset:-2px}
.ss-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 2px);line-height:16px;color:var(--dsw-alias-label-secondary)}
.ss-chip{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2, rgba(0,0,0,.06));color:var(--dsw-alias-label-secondary);font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 2px);line-height:16px;white-space:nowrap}
.ss-snippet{margin-top:3px;font-size:var(--dsh-content-font-size-secondary, 13px);line-height:20px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.ss-mark{padding:0 1px;border-radius:2px;background:color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 16%, transparent);color:var(--dsw-alias-brand-primary, #2563eb);font-weight:600}
.ss-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:112px;padding:16px;box-sizing:border-box;text-align:center;color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary, 13px);line-height:20px}
.ss-retry{height:26px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.18));border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
.ss-retry:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))}
.ss-error{color:var(--dsw-alias-state-error-primary, #c62828)}
.ss-jumping{display:flex;align-items:center;gap:6px;margin-bottom:4px;color:var(--dsw-alias-label-secondary);font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 2px);line-height:16px}
.ss-spinner{width:10px;height:10px;flex:none;border:1.5px solid var(--dsw-alias-label-tertiary, #999);border-top-color:transparent;border-radius:50%;animation:ss-spin .8s linear infinite}
@keyframes ss-spin{to{transform:rotate(360deg)}}
.ss-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.ss-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 14px;border-top:.5px solid var(--dsw-alias-border-l1, rgba(0,0,0,.12));font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 2px);line-height:16px;color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))}
.ss-count{font-variant-numeric:tabular-nums}
::highlight(session-search){background-color:#ffe066;color:#111}
.ss-crash{padding:0 6px;color:var(--dsw-alias-state-error-primary, #c62828);font-size:12px}
@media (prefers-reduced-motion: reduce){.ss-spinner{animation:none}}
@media (max-width:480px){.ss-backdrop{padding:8px}.ss-panel{max-height:calc(100dvh - 16px)}.ss-head{padding:10px 12px;gap:8px}.ss-input{font-size:14px}}

`

    /* --------------------------------------------------------------------- *
     * Locale
     * --------------------------------------------------------------------- */

    const zh = {
      'trigger.title': '搜索本会话内容',
      'trigger.hint': '搜索本会话内容（{keys}）',
      'dialog.aria': '搜索本会话内容',
      'placeholder': '搜索本会话内容…',
      'scope.label': '搜索范围',
      'scope.conversation': '对话',
      'scope.all': '全部',
      'hint': '搜索整个会话的完整记录，包括已不在上下文里的早期内容。',
      'searching': '搜索中…',
      'empty': '没有找到匹配内容',
      'idle': '输入关键词搜索本会话',
      'count': '共 {total} 条匹配',
      'truncated': '仅显示最近 {shown} 条',
      'footer.keys': '↑↓ 选择 · Enter 跳转 · Esc 关闭',
      'close': '关闭',
      'turn': '第 {turn} 轮',
      'turnless': '首轮之前',
      'matches': '{count} 处',
      'jump.loading': '正在定位…',
      'jump.unavailable': '当前会话不可用，无法跳转',
      'jump.failed': '未能定位到这条内容，可能已被压缩或不在已加载的历史里',
      'jump.landed': '已跳到第 {turn} 轮',
      'jump.landedNoTurn': '已跳到匹配位置',
      'retry': '重试',
      'role.prompt': '提问',
      'role.context': '上下文',
      'role.answer': '回答',
      'role.thought': '思考',
      'role.toolCall': '工具调用',
      'role.toolResult': '工具结果',
      'role.toolResultFailed': '工具结果（失败）',
      'role.error': '错误',
      'role.todo': '待办',
      'role.other': '内容',
      'error.network': '搜索服务连接失败',
      'error.unavailable': '搜索服务不可用',
      'error.invalidQuery': '搜索词无效',
      'error.sessionMissing': '当前会话不存在',
      'error.forbidden': '请求被拒绝',
      'error.generic': '搜索失败',
    }

    const en = {
      'trigger.title': 'Search this conversation',
      'trigger.hint': 'Search this conversation ({keys})',
      'dialog.aria': 'Search this conversation',
      'placeholder': 'Search this conversation…',
      'scope.label': 'Search scope',
      'scope.conversation': 'Conversation',
      'scope.all': 'Everything',
      'hint': 'Searches the whole conversation, including content that has left the context window.',
      'searching': 'Searching…',
      'empty': 'No matches',
      'idle': 'Type to search this conversation',
      'count': '{total} matches',
      'truncated': 'showing the newest {shown}',
      'footer.keys': '↑↓ select · Enter jump · Esc close',
      'close': 'Close',
      'turn': 'Turn {turn}',
      'turnless': 'Before the first turn',
      'matches': '{count} hits',
      'jump.loading': 'Locating…',
      'jump.unavailable': 'This conversation is unavailable, so it cannot be located',
      'jump.failed': 'That content could not be located; it may be compacted or outside the loaded history',
      'jump.landed': 'Jumped to turn {turn}',
      'jump.landedNoTurn': 'Jumped to the matching content',
      'retry': 'Retry',
      'role.prompt': 'Prompt',
      'role.context': 'Context',
      'role.answer': 'Answer',
      'role.thought': 'Reasoning',
      'role.toolCall': 'Tool call',
      'role.toolResult': 'Tool result',
      'role.toolResultFailed': 'Tool result (failed)',
      'role.error': 'Error',
      'role.todo': 'Todo',
      'role.other': 'Content',
      'error.network': 'Could not reach the search service',
      'error.unavailable': 'The search service is unavailable',
      'error.invalidQuery': 'The query is not valid',
      'error.sessionMissing': 'This conversation no longer exists',
      'error.forbidden': 'The request was refused',
      'error.generic': 'Search failed',
    }

    /* --------------------------------------------------------------------- *
     * Small pure helpers
     * --------------------------------------------------------------------- */

    /**
     * @param time - epoch milliseconds.
     * @returns a compact local time, with the date when it is not today.
     */
    function formatTime(time) {
      const date = new Date(time)
      if (Number.isNaN(date.getTime())) return ''
      const today = new Date()
      const sameDay = date.toDateString() === today.toDateString()
      // The locale controller keeps <html lang> on the active UI language.
      const locale = typeof document === 'undefined' ? undefined : document.documentElement.lang || undefined
      return date.toLocaleString(locale, sameDay
        ? { hour: '2-digit', minute: '2-digit' }
        : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }

    /**
     * @param value - text to escape.
     * @returns a literal regular-expression fragment.
     */
    function escapeRegExp(value) {
      return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }

    /**
     * Highlight every query token inside one snippet.
     * @param text - the plain snippet.
     * @param tokens - lowercase query tokens.
     * @returns React children with marked matches.
     */
    function highlight(text, tokens) {
      if (tokens.length === 0 || text === '') return text
      const ordered = [...tokens].sort((left, right) => right.length - left.length)
      const parts = text.split(new RegExp(`(${ordered.map(escapeRegExp).join('|')})`, 'gi'))
      return parts.map((part, index) => (index % 2 === 1
        ? h('mark', { key: `mark-${index}`, className: 'ss-mark' }, part)
        : part))
    }

    /**
     * @param kind - one Host result kind.
     * @param name - tool name for tool calls.
     * @param failed - whether a tool result failed.
     * @param t - localizer.
     * @returns the localized role label.
     */
    function roleLabel(kind, name, failed, t) {
      switch (kind) {
        case 'prompt': return t('role.prompt')
        case 'context': return t('role.context')
        case 'answer': return t('role.answer')
        case 'thought': return t('role.thought')
        case 'tool-call': return name === undefined ? t('role.toolCall') : `${t('role.toolCall')} · ${name}`
        case 'tool-result': return failed === true ? t('role.toolResultFailed') : t('role.toolResult')
        case 'error': return t('role.error')
        case 'todo': return t('role.todo')
        default: return t('role.other')
      }
    }

    /**
     * Map a Host failure code to localized copy.
     * @param code - the Host code, when present.
     * @param t - localizer.
     * @returns the message to display.
     */
    function searchErrorMessage(code, t) {
      switch (code) {
        case 'invalid-query':
        case 'invalid-scope':
        case 'invalid-body': return t('error.invalidQuery')
        case 'session-not-found':
        case 'invalid-session-id': return t('error.sessionMissing')
        case 'search-unavailable':
        case 'method-not-allowed':
        case 'not-found': return t('error.unavailable')
        case 'forbidden': return t('error.forbidden')
        case 'network': return t('error.network')
        default: return t('error.generic')
      }
    }

    /**
     * Post one search request to the Host.
     * @param sessionId - Session to search.
     * @param query - the trimmed query.
     * @param scope - `conversation` or `all`.
     * @param signal - abort signal for a superseded query.
     * @returns the validated Host payload.
     */
    async function requestSearch(sessionId, query, scope, signal) {
      let response
      try {
        response = await fetch(new URL(ENDPOINT, window.location.href).toString(), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [REQUEST_MARKER]: '1',
          },
          body: JSON.stringify({ sessionId, query, scope, limit: SEARCH_LIMIT }),
          credentials: 'same-origin',
          cache: 'no-store',
          signal,
        })
      } catch (cause) {
        if (cause?.name === 'AbortError') throw cause
        const error = new Error(cause instanceof Error ? cause.message : String(cause))
        error.code = 'network'
        throw error
      }

      let payload
      try {
        payload = await response.json()
      } catch {
        payload = undefined
      }
      if (response.ok && payload !== undefined && payload !== null && payload.ok === true) return payload

      const error = new Error(payload !== undefined && payload !== null && typeof payload.message === 'string'
        ? payload.message
        : `HTTP ${response.status}`)
      error.code = payload !== undefined && payload !== null && typeof payload.code === 'string'
        ? payload.code
        : `http-${response.status}`
      throw error
    }

    /**
     * @param element - a candidate Chat row.
     * @returns whether the row is laid out and visible.
     */
    function isVisible(element) {
      if (element === null || element === undefined) return false
      if (typeof element.getBoundingClientRect !== 'function') return false
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      return window.getComputedStyle(element).visibility !== 'hidden'
    }

    /**
     * @param key - a Chat node key.
     * @returns the row element for that node, when rendered.
     */
    function nodeElement(key) {
      const escaped = window.CSS?.escape === undefined
        ? key.replace(/["\\]/g, '\\$&')
        : window.CSS.escape(key)
      try {
        // A second Session view can stay mounted while hidden; prefer the row
        // that is actually laid out.
        for (const row of document.querySelectorAll(`[data-chat-node-key="${escaped}"]`)) {
          if (isVisible(row)) return row
        }
      } catch {
        return null
      }
      return null
    }

    /**
     * Find the rendered rows for one search result.
     *
     * The exact event row is preferred. When it is inside a folded work-details
     * process (laid out with zero height), the first visible row of the same
     * Turn is used instead, and the whole Turn is highlighted.
     * @param chat - the loaded Chat snapshot, when available.
     * @param item - the search result being located.
     * @returns the rows to reveal, or null when nothing is rendered yet.
     */
    function findAnchor(chat, item, tokens) {
      const turn = typeof item.turn === 'number' ? item.turn : null
      if (chat !== null && chat !== undefined && turn !== null) {
        const keys = chat.locations.getTurn(turn)
        const visible = []
        let anchorIndex = -1
        for (const key of keys) {
          const node = chat.nodes.get(key)
          if (node === undefined || node.visibility === 'hidden') continue
          if (node.anchorSeq <= item.seq) anchorIndex = visible.length
          visible.push(key)
        }
        const ordered = []
        if (anchorIndex >= 0) ordered.push(visible[anchorIndex])
        for (let index = anchorIndex + 1; index < visible.length; index += 1) ordered.push(visible[index])
        for (let index = anchorIndex - 1; index >= 0; index -= 1) ordered.push(visible[index])
        for (const key of ordered) {
          const element = nodeElement(key)
          if (isVisible(element)) return [element]
        }
      }
      if (turn !== null) {
        const rows = [...document.querySelectorAll(`[data-chat-turn="${turn}"]`)].filter(isVisible)
        if (rows.length > 0) {
          const matched = rows.find(row => containsToken(row.textContent ?? '', tokens))
          return [matched ?? rows[0]]
        }
      }
      if (chat !== null && chat !== undefined) {
        const nodes = [...chat.nodes.values()]
          .filter(node => node.visibility !== 'hidden' && node.anchorSeq <= item.seq)
          .sort((left, right) => right.anchorSeq - left.anchorSeq)
        for (const node of nodes.slice(0, 40)) {
          const element = nodeElement(node.key)
          if (isVisible(element)) return [element]
        }
      }
      return null
    }

    /** Pending highlight cleanup, so a newer jump cannot be cleared early. */
    let flashTimer = null
    /** Rows currently carrying the highlight. */
    let flashRows = []

    /** Turn whose rows also receive keyword highlights, when known. */
    let flashTurn = null

    /**
     * Paint one row's landing highlight inline.
     *
     * Inline styles survive React re-rendering the row and outrank host rules
     * that clear outlines on focused rows.
     * @param row - the located Chat row.
     */
    function paintFlash(row) {
      if (!(row instanceof HTMLElement)) return
      row.style.outline = '2px solid var(--dsw-alias-brand-primary, #2563eb)'
      row.style.outlineOffset = '3px'
      row.style.borderRadius = '8px'
    }

    /**
     * Remove one row's landing highlight.
     * @param row - the located Chat row.
     */
    function clearFlash(row) {
      if (!(row instanceof HTMLElement)) return
      row.style.outline = ''
      row.style.outlineOffset = ''
      row.style.borderRadius = ''
    }

    /**
     * @param text - visible row text.
     * @param tokens - lowercase query tokens.
     * @returns whether any token appears in the text.
     */
    function containsToken(text, tokens) {
      if (text === '' || tokens.length === 0) return false
      const lower = text.toLowerCase()
      return tokens.some(token => lower.includes(token))
    }

    /**
     * Rows whose text contributes keyword highlights: the located rows plus the
     * rest of the matched Turn, so a near-miss row selection still marks the word.
     * @param rows - located rows.
     * @returns unique rows to scan.
     */
    function keywordScope(rows) {
      if (flashTurn === null) return rows
      const scope = [...rows]
      for (const row of document.querySelectorAll(`[data-chat-turn="${flashTurn}"]`)) {
        if (!scope.includes(row)) scope.push(row)
      }
      return scope
    }

    /**
     * Highlight query tokens inside the located rows without touching their DOM.
     *
     * Uses the CSS Custom Highlight API, so React rendering and host styles stay
     * untouched; browsers without it keep the row outline only.
     * @param rows - rendered rows for the result.
     * @param tokens - lowercase query tokens.
     */
    function paintKeywordHighlight(rows, tokens) {
      clearKeywordHighlight()
      if (tokens.length === 0) return
      if (typeof CSS === 'undefined' || CSS.highlights === undefined || typeof Highlight === 'undefined') return
      const ranges = []
      for (const row of rows) {
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            const parent = node.parentElement
            if (parent === null) return NodeFilter.FILTER_REJECT
            if (parent.closest('script, style, noscript, textarea')) return NodeFilter.FILTER_REJECT
            return node.nodeValue === '' ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
          },
        })
        let node = walker.nextNode()
        while (node !== null && ranges.length < 200) {
          const text = node.nodeValue ?? ''
          const lower = text.toLowerCase()
          for (const token of tokens) {
            let from = 0
            for (;;) {
              const found = lower.indexOf(token, from)
              if (found < 0 || ranges.length >= 200) break
              const range = document.createRange()
              range.setStart(node, found)
              range.setEnd(node, found + token.length)
              ranges.push(range)
              from = found + token.length
            }
          }
          node = walker.nextNode()
        }
      }
      if (ranges.length === 0) return
      CSS.highlights.set(KEYWORD_HIGHLIGHT, new Highlight(...ranges))
    }

    /** Remove the current keyword highlight, when the API exists. */
    function clearKeywordHighlight() {
      if (typeof CSS === 'undefined' || CSS.highlights === undefined) return
      CSS.highlights.delete(KEYWORD_HIGHLIGHT)
    }

    /**
     * Scroll one located block into view and flash its rows.
     *
     * History paging can re-render the located rows right after landing, so the
     * highlight is re-asserted briefly instead of being applied once.
     * @param rows - rendered Chat rows for the result.
     */
    function reveal(rows, tokens, turn) {
      if (flashTimer !== null) {
        window.clearInterval(flashTimer)
        for (const row of flashRows) clearFlash(row)
      }
      const reduced = typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      for (const row of rows) paintFlash(row)
      // A long smooth scroll can outlive the reader's attention; land distant
      // rows immediately so the highlight and the reading position agree.
      const rect = rows[0].getBoundingClientRect()
      const far = rect.top < -window.innerHeight * 2 || rect.top > window.innerHeight * 2
      rows[0].scrollIntoView({ block: 'center', behavior: reduced || far ? 'auto' : 'smooth' })
      flashTurn = typeof turn === 'number' ? turn : null
      paintKeywordHighlight(keywordScope(rows), tokens)
      flashRows = rows
      let elapsed = 0
      flashTimer = window.setInterval(() => {
        elapsed += 100
        for (const row of flashRows) paintFlash(row)
        // A paged-in window can replace the located text nodes; re-walk a few
        // times so the keyword highlight survives the new DOM.
        if (elapsed % 300 === 0) paintKeywordHighlight(keywordScope(flashRows), tokens)
        if (elapsed < FLASH_MS) return
        window.clearInterval(flashTimer)
        for (const row of flashRows) clearFlash(row)
        clearKeywordHighlight()
        flashRows = []
        flashTurn = null
        flashTimer = null
      }, 100)
    }

    /**
     * @param item - one search result.
     * @returns a stable identity for the current result set.
     */
    function itemKey(item) {
      return `${item.seq}:${item.kind}:${item.time}`
    }

    /**
     * @param milliseconds - delay length.
     * @returns a promise resolved after the delay.
     */
    function sleep(milliseconds) {
      return new Promise(resolve => window.setTimeout(resolve, milliseconds))
    }

    /**
     * Move keyboard focus onto a located Chat row without re-scrolling it.
     * @param row - the row revealed for the jump.
     */
    function focusLanding(row) {
      if (!(row instanceof HTMLElement)) return
      row.setAttribute('tabindex', '-1')
      try {
        row.focus({ preventScroll: true })
      } catch {
        row.focus()
      }
    }

    /* --------------------------------------------------------------------- *
     * Components
     * --------------------------------------------------------------------- */

    /** The search trigger glyph. */
    function SearchIcon({ size = 16 }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        'aria-hidden': true,
        focusable: 'false',
        fill: 'none',
      },
      h('circle', { cx: 7, cy: 7, r: 4.6, stroke: 'currentColor', strokeWidth: 1.4 }),
      h('path', { d: 'M10.6 10.6 13.8 13.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }))
    }

    /** The close glyph. */
    function CloseIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        'aria-hidden': true,
        focusable: 'false',
        fill: 'none',
      },
      h('path', { d: 'M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }))
    }

    /**
     * Keep one panel failure from blanking the whole composer control.
     */
    class PanelErrorBoundary extends React.Component {
      /**
       * @param props - slot props, including the localizer.
       */
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      /** @param error - the rendered subtree failure. @returns the crash state. */
      static getDerivedStateFromError(error) {
        return { error }
      }

      /** @param error - the rendered subtree failure. */
      componentDidCatch(error) {
        console.error('session-search: search panel failed:', error)
      }

      /** @returns the fallback chip or the protected subtree. */
      render() {
        if (this.state.error === null) return this.props.children
        return h('span', {
          className: 'ss-crash',
          title: String(this.state.error?.stack ?? this.state.error),
        }, typeof this.props.t === 'function' ? this.props.t('error.generic') : 'Search failed')
      }
    }

    /**
     * Subscribe to the Chat snapshot only while the panel needs to resolve rows.
     * @param props - all panel props.
     * @returns the panel bound to the live Chat snapshot.
     */
    function ChatAwarePanel(props) {
      const chat = props.useChat(snapshot => snapshot)
      return h(SearchPanel, { ...props, chat })
    }

    /**
     * Fall back to Turn-level anchoring if the live Chat hook is unavailable.
     */
    class ChatFallbackBoundary extends React.Component {
      /**
       * @param props - all panel props.
       */
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      /** @returns the fallback state. */
      static getDerivedStateFromError() {
        return { failed: true }
      }

      /** @param error - the hook path failure. */
      componentDidCatch(error) {
        console.warn('session-search: live Chat rows are unavailable; anchoring by turn:', error)
      }

      /** @returns the live panel or the Turn-only panel. */
      render() {
        if (this.state.failed) return h(SearchPanel, { ...this.props, chat: null })
        return this.props.children
      }
    }

    /**
     * The search panel rendered through a body portal.
     * @param props - Session identity, the live Chat snapshot, localizer, and close action.
     * @returns the panel element.
     */
    function SearchPanel({
      sessionId, chat, sessions, t, announce, onClose,
    }) {
      const [query, setQuery] = useState('')
      const [scope, setScope] = useState('conversation')
      const [status, setStatus] = useState('idle')
      const [result, setResult] = useState(null)
      const [errorText, setErrorText] = useState(null)
      const [selected, setSelected] = useState(0)
      const [jumping, setJumping] = useState(null)
      const [jumpError, setJumpError] = useState(null)
      const [retryToken, setRetryToken] = useState(0)
      const inputRef = useRef(null)
      const bodyRef = useRef(null)
      const panelRef = useRef(null)
      const chatRef = useRef(chat)
      const tRef = useRef(t)
      const jumpingRef = useRef(false)
      const aliveRef = useRef(true)
      const landedRef = useRef(false)
      const openerRef = useRef(typeof document === 'undefined' ? null : document.activeElement)
      chatRef.current = chat
      tRef.current = t

      const tokens = useMemo(() => {
        const trimmed = query.trim().toLowerCase()
        return trimmed === '' ? [] : [...new Set(trimmed.split(/\s+/).filter(Boolean))]
      }, [query])

      useEffect(() => {
        inputRef.current?.focus()
      }, [])

      useEffect(() => () => {
        aliveRef.current = false
        if (landedRef.current) return
        const opener = openerRef.current
        if (opener instanceof HTMLElement && opener.isConnected && typeof opener.focus === 'function') {
          opener.focus({ preventScroll: true })
        }
      }, [])

      useEffect(() => {
        const trap = (event) => {
          if (event.key !== 'Tab' || panelRef.current === null) return
          const focusable = [...panelRef.current.querySelectorAll('input, button:not([tabindex="-1"])')]
            .filter(element => element.disabled !== true)
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          const active = document.activeElement
          if (event.shiftKey) {
            if (active === first || !focusable.includes(active)) {
              event.preventDefault()
              last.focus()
            }
          } else if (active === last || !focusable.includes(active)) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', trap, true)
        return () => document.removeEventListener('keydown', trap, true)
      }, [])

      useEffect(() => {
        if (bodyRef.current === null) return
        const current = bodyRef.current.querySelector('[data-selected="true"]')
        if (current !== null) current.scrollIntoView({ block: 'nearest' })
      }, [selected, result])

      useEffect(() => {
        const trimmed = query.trim()
        setJumpError(null)
        if (trimmed === '') {
          setStatus('idle')
          setResult(null)
          setErrorText(null)
          setSelected(0)
          return undefined
        }
        const controller = new AbortController()
        setStatus('searching')
        setResult(null)
        setErrorText(null)
        setSelected(0)
        const timer = window.setTimeout(() => {
          void requestSearch(sessionId, trimmed, scope, controller.signal)
            .then(payload => {
              if (controller.signal.aborted) return
              setResult(payload)
              setStatus('ready')
            })
            .catch(error => {
              if (controller.signal.aborted) return
              if (error?.name === 'AbortError') return
              console.warn('session-search: query failed', error)
              setErrorText(searchErrorMessage(error?.code, tRef.current))
              setStatus('error')
            })
        }, DEBOUNCE_MS)
        return () => {
          window.clearTimeout(timer)
          controller.abort()
        }
      }, [query, scope, sessionId, retryToken])

      const jump = useCallback(async (item) => {
        if (jumpingRef.current) return
        jumpingRef.current = true
        setJumpError(null)
        setJumping(itemKey(item))
        try {
          const binding = sessions?.binding?.(sessionId)
          if (binding === undefined || binding === null || binding.session === undefined) {
            setJumpError(tRef.current('jump.unavailable'))
            return
          }
          await binding.session.loadThrough(item.seq)
          const deadline = Date.now() + LOCATE_TIMEOUT_MS
          let rows = null
          while (aliveRef.current && Date.now() < deadline) {
            rows = findAnchor(chatRef.current, item, tokens)
            if (rows !== null) break
            await sleep(LOCATE_INTERVAL_MS)
          }
          if (!aliveRef.current) return
          if (rows === null) {
            setJumpError(tRef.current('jump.failed'))
            return
          }
          reveal(rows, tokens, item.turn)
          landedRef.current = true
          focusLanding(rows[0])
          announce(typeof item.turn === 'number'
            ? tRef.current('jump.landed', { turn: item.turn })
            : tRef.current('jump.landedNoTurn'))
          onClose()
        } catch (error) {
          console.warn('session-search: jump failed', error)
          if (aliveRef.current) setJumpError(tRef.current('jump.failed'))
        } finally {
          jumpingRef.current = false
          if (aliveRef.current) setJumping(null)
        }
      }, [sessions, sessionId, announce, onClose, tokens])

      const move = useCallback((step) => {
        const items = result?.items ?? []
        if (items.length === 0) return
        setSelected(current => (current + step + items.length) % items.length)
      }, [result])

      const onKeyDown = useCallback((event) => {
        if (event.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
          return
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          move(1)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          move(-1)
          return
        }
        if (event.key === 'Enter' && event.target === inputRef.current) {
          const item = result?.items?.[selected]
          if (item === undefined) return
          event.preventDefault()
          void jump(item)
        }
      }, [move, jump, onClose, result, selected])

      const items = result?.items ?? []
      const activeId = items.length > 0 ? `ss-option-${selected}` : undefined
      let body
      if (status === 'idle') {
        body = h('div', { className: 'ss-empty' }, t('hint'))
      } else if (status === 'searching') {
        body = h('div', { className: 'ss-empty', role: 'status' },
          h('span', { className: 'ss-spinner', 'aria-hidden': true }),
          h('span', { style: { marginLeft: 8 } }, t('searching')))
      } else if (status === 'error') {
        body = h('div', { className: 'ss-empty ss-error' },
          h('span', { role: 'alert' }, errorText ?? t('error.generic')),
          h('button', {
            type: 'button',
            className: 'ss-retry',
            onClick: () => setRetryToken(token => token + 1),
          }, t('retry')))
      } else if (items.length === 0) {
        body = h('div', { className: 'ss-empty', role: 'status' }, t('empty'))
      } else {
        body = items.map((item, index) => h('div', {
          key: `${item.seq}:${item.kind}:${index}`,
          id: `ss-option-${index}`,
          role: 'option',
          className: 'ss-item',
          'aria-selected': selected === index ? 'true' : 'false',
          'data-selected': selected === index ? 'true' : undefined,
          onMouseDown: event => event.preventDefault(),
          onMouseEnter: () => setSelected(index),
          onClick: () => { void jump(item) },
        },
        jumping === itemKey(item)
          ? h('div', { className: 'ss-jumping' },
            h('span', { className: 'ss-spinner', 'aria-hidden': true }),
            h('span', null, t('jump.loading')))
          : null,
        h('div', { className: 'ss-meta' },
          h('span', { className: 'ss-chip', 'data-role': item.role }, roleLabel(item.kind, item.name, item.failed, t)),
          h('span', null, item.turn === null ? t('turnless') : t('turn', { turn: item.turn })),
          h('span', null, formatTime(item.time)),
          item.matches > 1 ? h('span', null, t('matches', { count: item.matches })) : null),
        h('div', { className: 'ss-snippet' }, highlight(item.snippet, tokens))))
      }

      const footerLeft = status === 'ready' && result !== null
        ? h('span', { className: 'ss-count', role: 'status' },
          t('count', { total: result.total }),
          result.truncated ? ` · ${t('truncated', { shown: result.items.length })}` : '')
        : null
      const footerRight = jumpError !== null
        ? h('span', { className: 'ss-error', role: 'status' }, jumpError)
        : h('span', null, t('footer.keys'))

      return createPortal(h('div', {
        className: 'ss-backdrop',
        onMouseDown: event => { if (event.target === event.currentTarget) onClose() },
      },
      h('div', {
        ref: panelRef,
        className: 'ss-panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('dialog.aria'),
        'data-session-search-panel': '',
        onKeyDown,
      },
      h('div', { className: 'ss-head' },
        h('span', { className: 'ss-icon' }, h(SearchIcon)),
        h('input', {
          ref: inputRef,
          className: 'ss-input',
          type: 'text',
          value: query,
          maxLength: 200,
          placeholder: t('placeholder'),
          'aria-label': t('dialog.aria'),
          role: 'combobox',
          'aria-expanded': 'true',
          'aria-controls': 'ss-listbox',
          'aria-autocomplete': 'list',
          'aria-activedescendant': activeId,
          spellCheck: false,
          autoComplete: 'off',
          autoCorrect: 'off',
          onChange: event => setQuery(event.target.value),
        }),
        h('div', { className: 'ss-scope', role: 'group', 'aria-label': t('scope.label') },
          h('button', {
            type: 'button',
            className: 'ss-scopeBtn',
            'aria-pressed': scope === 'conversation' ? 'true' : 'false',
            onClick: () => setScope('conversation'),
          }, t('scope.conversation')),
          h('button', {
            type: 'button',
            className: 'ss-scopeBtn',
            'aria-pressed': scope === 'all' ? 'true' : 'false',
            onClick: () => setScope('all'),
          }, t('scope.all'))),
        h('button', {
          type: 'button',
          className: 'ss-close',
          'aria-label': t('close'),
          title: t('close'),
          onClick: onClose,
        }, h(CloseIcon))),
      h('div', {
        ref: bodyRef,
        id: 'ss-listbox',
        className: 'ss-body',
        role: 'listbox',
        'aria-label': t('dialog.aria'),
        'aria-busy': status === 'searching' ? 'true' : 'false',
      }, body),
      h('div', { className: 'ss-foot' }, footerLeft, footerRight))), document.body)
    }

    /**
     * Choose the panel shape for the standard props available in this assembly.
     * @param props - Session identity, standard hooks, localizer, and close action.
     * @returns the panel.
     */
    function PanelHost(props) {
      if (typeof props.useChat !== 'function') return h(SearchPanel, { ...props, chat: null })
      return h(ChatFallbackBoundary, props, h(ChatAwarePanel, props))
    }

    /**
     * The composer search control and its modal panel.
     * @param props - Session identity, standard hooks, localizer, and sessions service.
     * @returns the trigger and, while open, the panel.
     */
    function SearchTrigger({ sessionId, useChat, t, sessions }) {
      const [open, setOpen] = useState(false)
      const [notice, setNotice] = useState('')

      useEffect(() => {
        setOpen(false)
      }, [sessionId])

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.defaultPrevented) return
          if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
          if (event.key !== 'f' && event.key !== 'F') return
          // Leave the shortcut to another modal that owns the screen.
          const modal = document.querySelector('[aria-modal="true"]')
          if (modal !== null && modal.getAttribute('data-session-search-panel') === null) return
          event.preventDefault()
          setOpen(true)
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [])

      const close = useCallback(() => { setOpen(false) }, [])

      const announce = useCallback((message) => {
        setNotice('')
        window.setTimeout(() => setNotice(message), 30)
      }, [])

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: 'ss-trigger',
          title: t('trigger.hint', { keys: SHORTCUT }),
          'aria-label': t('trigger.title'),
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          'aria-keyshortcuts': 'Meta+F Control+F',
          onClick: () => { setOpen(current => !current) },
        }, h(SearchIcon)),
        h('span', {
          className: 'ss-sr',
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'true',
        }, notice),
        open
          ? h(PanelErrorBoundary, { t }, h(PanelHost, {
            sessionId, useChat, t, sessions, announce, onClose: close,
          }))
          : null)
    }

    /* --------------------------------------------------------------------- *
     * Plugin
     * --------------------------------------------------------------------- */

    return {
      inject: ['slots', 'locale', 'sessions'],
      apply(ctx) {
        const sessions = ctx.sessions

        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'session-search: dictionaries')

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-session-search', '')
          style.textContent = STYLE
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'session-search: styles')

        function Trigger(props) {
          return h(SearchTrigger, { ...props, sessions })
        }


        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'session-search.trigger',
          order: 10,
          locale: NS,
        }, Trigger))
      },
    }
  },
})
