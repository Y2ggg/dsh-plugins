/**
 * Pure search over one Session's raw event log.
 *
 * Shared by the Host HTTP route (the in-page search panel) and the
 * model-facing `session_content_search` tool, so both answer from exactly the
 * same extraction rules.
 *
 * The search is a literal, whitespace-flexible substring scan rather than an
 * FTS tokenizer match: a multi-word query requires every token, and CJK text
 * matches character runs the tokenizer would not segment.
 */

/** Scopes accepted by the route and the tool. */
export const SEARCH_SCOPES = ['conversation', 'all']

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const MAX_QUERY_LENGTH = 200
const SNIPPET_BEFORE = 60
const SNIPPET_AFTER = 120

/** Stable failure code for invalid caller input. */
export class SearchInputError extends Error {
  /**
   * @param code - machine-readable code returned to the caller.
   * @param message - human-readable detail.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SearchInputError'
    this.code = code
  }
}

/**
 * Validate and split one free-text query.
 * @param raw - the caller-supplied query.
 * @returns the trimmed query and its unique lowercase tokens.
 * @throws {SearchInputError} when the query is missing, empty, or too long.
 */
export function parseQuery(raw) {
  if (typeof raw !== 'string') throw new SearchInputError('invalid-query', 'query must be a string')
  const query = raw.trim()
  if (query === '') throw new SearchInputError('invalid-query', 'query is empty')
  if (query.length > MAX_QUERY_LENGTH) {
    throw new SearchInputError('invalid-query', `query is longer than ${MAX_QUERY_LENGTH} characters`)
  }
  const tokens = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))]
  if (tokens.length === 0) throw new SearchInputError('invalid-query', 'query has no searchable tokens')
  return { query, tokens }
}

/**
 * Normalize an optional scope.
 * @param raw - `conversation`, `all`, or undefined.
 * @returns the accepted scope.
 * @throws {SearchInputError} for an unknown scope.
 */
export function parseScope(raw) {
  if (raw === undefined || raw === null || raw === '') return 'conversation'
  if (!SEARCH_SCOPES.includes(raw)) {
    throw new SearchInputError('invalid-scope', `scope must be one of ${SEARCH_SCOPES.join(', ')}`)
  }
  return raw
}

/**
 * Clamp a caller-supplied result limit.
 * @param raw - the requested limit.
 * @param fallback - limit used when the value is absent.
 * @returns an integer between 1 and {@link MAX_LIMIT}.
 */
export function parseLimit(raw, fallback = DEFAULT_LIMIT) {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  if (!Number.isFinite(value)) return fallback
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(value)))
}

/**
 * Search one Session log.
 * @param events - the complete raw event log, ascending by seq.
 * @param options - validated query, scope, limit, and optional self-exclusion.
 * @returns matching segments, newest first.
 */
export function searchSessionEvents(events, options) {
  const { query, tokens } = parseQuery(options.query)
  const scope = parseScope(options.scope)
  const limit = parseLimit(options.limit)
  const documents = buildDocuments(events, scope, options.excludeToolName)

  const items = []
  for (const document of documents) {
    const haystack = document.text.toLowerCase()
    if (!tokens.every(token => haystack.includes(token))) continue
    items.push({
      seq: document.seq,
      turn: document.turn,
      kind: document.kind,
      role: document.role,
      time: document.time,
      name: document.name,
      failed: document.failed === true,
      matches: countOccurrences(haystack, tokens),
      snippet: snippetAround(document.text, tokens),
    })
  }

  // Newest first: the content a reader is most likely to look for is recent.
  // Array.prototype.sort is stable, so same-event segments keep extraction
  // order (answer before reasoning).
  items.sort((left, right) => right.seq - left.seq)
  return {
    query,
    scope,
    total: items.length,
    truncated: items.length > limit,
    items: items.slice(0, limit),
  }
}

/**
 * Build one searchable document per semantic segment of the log.
 * @param events - the raw event log.
 * @param scope - `conversation` (human prompts and answers) or `all`.
 * @param excludeToolName - skip this tool's own calls and results.
 * @returns documents with their owner event, turn, and display kind.
 */
function buildDocuments(events, scope, excludeToolName) {
  const excludedCalls = excludeToolName === undefined
    ? new Set()
    : new Set(events
      .filter(event => event.type === 'tool/call' && event.data?.name === excludeToolName)
      .map(event => event.data.callId))
  const all = scope === 'all'
  const documents = []
  let turn = null

  for (const event of events) {
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      if (typeof data.turn === 'number') turn = data.turn
      continue
    }
    const eventTurn = typeof data.turn === 'number' ? data.turn : turn

    const push = (kind, role, text, extra = {}) => {
      if (typeof text !== 'string' || text.trim() === '') return
      documents.push({
        seq: event.seq,
        time: event.time,
        turn: eventTurn,
        kind,
        role,
        text,
        ...extra,
      })
    }

    switch (event.type) {
      case 'user/message': {
        const human = data.source?.kind === 'user'
        if (!all && !human) break
        push(human ? 'prompt' : 'context', 'user', blocksText(data.content, { text: true }))
        break
      }
      case 'assistant/message': {
        const content = data.message?.content
        push('answer', 'assistant', blocksText(content, { text: true }))
        if (all) push('thought', 'reasoning', blocksText(content, { reasoning: true }))
        break
      }
      case 'tool/call': {
        if (!all || excludedCalls.has(data.callId)) break
        push('tool-call', 'tool', joinText([data.name, typeof data.arguments === 'string' ? data.arguments : '']), {
          name: typeof data.name === 'string' ? data.name : undefined,
        })
        break
      }
      case 'tool/result': {
        if (!all) break
        const callId = data.message?.toolCallId
        if (excludedCalls.has(callId)) break
        const error = data.error
        const text = joinText([
          blocksText(data.message?.content, { text: true }),
          error === undefined ? '' : joinText([error.name, error.code]),
        ])
        push('tool-result', 'tool', text, { failed: error !== undefined || data.message?.isError === true })
        break
      }
      case 'turn/end': {
        if (!all) break
        const reason = data.reason
        if (reason?.kind === 'error') push('error', 'error', reason.error?.message ?? 'error')
        break
      }
      case 'todo/write': {
        if (!all) break
        const todos = Array.isArray(data.todos) ? data.todos : []
        push('todo', 'todo', joinText(todos.flatMap(todo => [todo?.status, todo?.content])))
        break
      }
      default:
        break
    }
  }
  return documents
}

/**
 * Extract displayable text from message content blocks.
 * @param blocks - message content blocks.
 * @param types - block types to include.
 * @returns newline-joined text.
 */
function blocksText(blocks, types) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (types[block.type] === true && typeof block.text === 'string') parts.push(block.text)
  }
  return joinText(parts)
}

/**
 * Trim, drop empties, and join text parts.
 * @param parts - candidate text parts.
 * @returns the joined text.
 */
function joinText(parts) {
  return parts.map(part => (typeof part === 'string' ? part.trim() : '')).filter(Boolean).join('\n')
}

/**
 * Count non-overlapping occurrences of every token.
 * @param haystack - lowercase event text.
 * @param tokens - lowercase query tokens.
 * @returns the total occurrence count.
 */
function countOccurrences(haystack, tokens) {
  let count = 0
  for (const token of tokens) {
    let from = 0
    for (;;) {
      const found = haystack.indexOf(token, from)
      if (found < 0) break
      count += 1
      from = found + token.length
    }
  }
  return count
}

/**
 * Build a one-line snippet window around the first match.
 *
 * The match is located on the same whitespace-collapsed, lowercased text the
 * window slices, so indentation and line breaks cannot shift the window past
 * the matched token.
 * @param text - the original segment text.
 * @param tokens - lowercase query tokens.
 * @returns the snippet with ellipses where text was clipped.
 */
function snippetAround(text, tokens) {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat === '') return ''
  const lower = flat.toLowerCase()
  let index = -1
  let length = 1
  for (const token of tokens) {
    const found = lower.indexOf(token)
    if (found < 0) continue
    if (index < 0 || found < index) {
      index = found
      length = token.length
    }
  }
  if (index < 0) return flat.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER)
  const start = Math.max(0, index - SNIPPET_BEFORE)
  const end = Math.min(flat.length, index + length + SNIPPET_AFTER)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}
