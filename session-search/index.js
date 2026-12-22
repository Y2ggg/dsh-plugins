/**
 * Host half of `@william-yang/dsh-session-search`.
 *
 * Two consumers share one search implementation over the current Session log:
 *
 * - `POST /api/session-search/query` serves the in-page search panel.
 * - The `session_content_search` tool lets the agent search its own session.
 *
 * Both read the log through `ctx.sessionQuery.readSession()`, so results cover
 * content that is no longer in the model context window, and neither exposes
 * another session's content: the tool derives its target from its caller, and
 * the route only serves same-origin, marker-bearing requests from the page.
 */
import {
  parseLimit, parseQuery, parseScope, SearchInputError, searchSessionEvents,
} from './search.js'

export const name = 'session-search'

/** Both consumers are optional, so a composition without them stays valid. */
export const inject = []

const ROUTE_PATH = '/api/session-search/query'
const REQUEST_MARKER = 'x-session-search'
const MAX_BODY_BYTES = 64 * 1024
const MAX_SESSION_ID_LENGTH = 200
const TOOL_DEFAULT_LIMIT = 15
const TOOL_NAME = 'session_content_search'

/** A Session that the query backend cannot serve (absent or unreadable). */
class SessionUnavailableError extends Error {
  /**
   * @param code - machine-readable code returned to the caller.
   * @param message - human-readable detail.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SessionUnavailableError'
    this.code = code
  }
}

/**
 * Register the Client route and the model-facing tool.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  ctx.inject(['webServer', 'sessionQuery'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (request, response) => { void serve(scoped, request, response) },
    }), 'session-search: query route')
  })

  ctx.inject(['tools', 'sessionQuery'], (scoped) => {
    scoped.effect(() => scoped.tools.register(createTool(scoped)), 'session-search: session_content_search tool')
  })
}

/**
 * Build the tool definition by hand: a plain-JS bundle has no build step for
 * `defineTool`, and the registry accepts a compiled definition.
 * @param ctx - the query-scoped context.
 * @returns the tool definition.
 */
function createTool(ctx) {
  return {
    name: TOOL_NAME,
    description: 'Search the complete logged content of the CURRENT conversation — prompts, answers, and, '
      + 'with scope "all", reasoning, tool calls, tool results, turn errors, and todos. '
      + 'Matching is literal and whitespace-flexible (all query tokens must appear), so it finds exact '
      + 'earlier text, command output, and decisions that are no longer in the context window. '
      + 'Only the caller\'s own session is searched. Results are the newest matching segments first.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Literal text to find; several space-separated words must all appear. Maximum 200 characters.',
        },
        scope: {
          type: 'string',
          enum: ['conversation', 'all'],
          description: '"conversation" (default) searches human prompts and assistant answers; '
            + '"all" also searches reasoning, tool calls, tool results, turn errors, and todos.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: `Maximum matching segments to return. Defaults to ${TOOL_DEFAULT_LIMIT}.`,
        },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string' },
          scope: { type: 'string', enum: ['conversation', 'all'] },
          total: { type: 'number' },
          truncated: { type: 'boolean' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seq: { type: 'number' },
                turn: { type: 'number' },
                kind: { type: 'string' },
                role: { type: 'string' },
                time: { type: 'number' },
                matches: { type: 'number' },
                name: { type: 'string' },
                failed: { type: 'boolean' },
                snippet: { type: 'string' },
              },
              required: ['seq', 'kind', 'role', 'time', 'matches', 'snippet'],
            },
          },
        },
        required: ['query', 'scope', 'total', 'truncated', 'items'],
      },
      render(_args, value) {
        return [{ type: 'text', text: renderToolResult(value) }]
      },
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined || agent === null) {
        throw new Error('session_content_search is only available to an agent call')
      }
      if (exec.signal?.aborted === true) throw new Error('cancelled')
      const result = await runSearch(ctx, {
        sessionId: agent.session.id,
        query: args?.query,
        scope: args?.scope,
        limit: args?.limit === undefined ? TOOL_DEFAULT_LIMIT : Math.min(parseLimit(args.limit, TOOL_DEFAULT_LIMIT), 50),
        excludeToolName: TOOL_NAME,
      })
      return {
        query: result.query,
        scope: result.scope,
        total: result.total,
        truncated: result.truncated,
        items: result.items.map(item => ({
          seq: item.seq,
          ...item.turn === null ? {} : { turn: item.turn },
          kind: item.kind,
          role: item.role,
          time: item.time,
          matches: item.matches,
          ...item.name === undefined ? {} : { name: item.name },
          ...item.failed === true ? { failed: true } : {},
          snippet: item.snippet,
        })),
      }
    },
  }
}

/**
 * Serve one browser search request.
 * @param ctx - the route-scoped context.
 * @param request - the Node request.
 * @param response - the Node response.
 */
async function serve(ctx, request, response) {
  try {
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST')
      send(response, 405, { ok: false, code: 'method-not-allowed', message: 'POST only' })
      return
    }
    if (!isAllowedCaller(ctx, request)) {
      send(response, 403, { ok: false, code: 'forbidden', message: 'cross-site request refused' })
      return
    }
    if (request.headers[REQUEST_MARKER] !== '1') {
      send(response, 403, { ok: false, code: 'forbidden', message: 'missing request marker' })
      return
    }

    let body
    try {
      body = await readJsonBody(request)
    } catch (error) {
      send(response, error.code === 'body-too-large' ? 413 : 400, {
        ok: false,
        code: error.code ?? 'invalid-body',
        message: 'expected a JSON body with a sessionId and query',
      })
      return
    }

    const result = await runSearch(ctx, {
      sessionId: normalizeSessionId(body?.sessionId),
      query: body?.query,
      scope: body?.scope,
      limit: body?.limit,
    })
    send(response, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof SearchInputError) {
      send(response, 400, { ok: false, code: error.code, message: error.message })
      return
    }
    if (error instanceof SessionUnavailableError) {
      send(response, error.code === 'session-not-found' ? 404 : 503, {
        ok: false,
        code: error.code,
        message: error.message,
      })
      return
    }
    console.warn('session-search: query failed:', error)
    send(response, 500, { ok: false, code: 'search-failed', message: 'the session log could not be searched' })
  }
}

/**
 * Validate, read, and search one session.
 * @param ctx - context providing `sessionQuery`.
 * @param request - raw session id, query, scope, limit, and self-exclusion.
 * @returns the search result with a validated query and scope.
 */
async function runSearch(ctx, request) {
  const { query } = parseQuery(request.query)
  const scope = parseScope(request.scope)
  const limit = parseLimit(request.limit)
  let snapshot
  try {
    snapshot = await ctx.sessionQuery.readSession(request.sessionId)
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    if (code.includes('NOT_FOUND') || /not found/i.test(String(error?.message ?? ''))) {
      throw new SessionUnavailableError('session-not-found', 'the requested session does not exist')
    }
    console.warn('session-search: cannot read the session log:', error)
    throw new SessionUnavailableError('search-unavailable', 'the session log is not readable')
  }
  return searchSessionEvents(snapshot.events ?? [], {
    query,
    scope,
    limit,
    excludeToolName: request.excludeToolName,
  })
}

/**
 * Validate a caller-supplied session id.
 * @param raw - the untrusted id.
 * @returns the trimmed id.
 * @throws {SearchInputError} for a missing or oversized id.
 */
function normalizeSessionId(raw) {
  if (typeof raw !== 'string') throw new SearchInputError('invalid-session-id', 'sessionId must be a string')
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_SESSION_ID_LENGTH) {
    throw new SearchInputError('invalid-session-id', 'sessionId is empty or too long')
  }
  return trimmed
}

/**
 * Accept a same-origin page request, including the desktop shell's forwarding.
 * @param ctx - context providing `webServer.getOrigin()`.
 * @param request - the Node request.
 * @returns whether the caller may use the route.
 */
function isAllowedCaller(ctx, request) {
  const origin = request.headers.origin
  if (origin === undefined) return true
  let expected
  try {
    expected = new URL(ctx.webServer.getOrigin())
  } catch {
    return false
  }
  let actual
  try {
    actual = new URL(origin)
  } catch {
    return false
  }
  if (actual.origin === expected.origin) return true
  if (actual.protocol !== expected.protocol || actual.port !== expected.port) return false
  return isLoopbackHostname(actual.hostname) && isLoopbackHostname(expected.hostname)
}

/**
 * @param hostname - a URL hostname.
 * @returns whether it names this machine.
 */
function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

/**
 * Read a bounded JSON request body.
 * @param request - the Node request.
 * @returns the parsed body, or an empty object for an empty body.
 */
async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error('request body is too large')
      error.code = 'body-too-large'
      throw error
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('request body is not valid JSON')
    error.code = 'invalid-body'
    throw error
  }
}

/**
 * Send one JSON response unless a handler already started one.
 * @param response - the Node response.
 * @param status - HTTP status.
 * @param payload - JSON-serializable body.
 */
function send(response, status, payload) {
  if (response.headersSent) {
    response.end()
    return
  }
  const body = JSON.stringify(payload)
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.end(body)
}

/**
 * Render one search value for the model.
 * @param value - the canonical tool output.
 * @returns human-readable lines.
 */
function renderToolResult(value) {
  if (value.total === 0) {
    return `No matches for "${value.query}" in this conversation (scope: ${value.scope}).`
  }
  const lines = [
    `Found ${value.total} matching segment${value.total === 1 ? '' : 's'} in this conversation `
      + `(scope: ${value.scope})${value.truncated ? `; showing the newest ${value.items.length}` : ''}.`,
  ]
  value.items.forEach((item, index) => {
    const place = item.turn === undefined ? 'Before the first turn' : `Turn ${item.turn}`
    lines.push(`${index + 1}. ${place} · ${toolRoleLabel(item)} · ${new Date(item.time).toISOString()}`)
    lines.push(`   ${item.snippet}`)
  })
  return lines.join('\n')
}

/**
 * @param item - one rendered search item.
 * @returns its role label for the model.
 */
function toolRoleLabel(item) {
  switch (item.kind) {
    case 'prompt': return 'Prompt'
    case 'context': return 'Context'
    case 'answer': return 'Answer'
    case 'thought': return 'Reasoning'
    case 'tool-call': return item.name === undefined ? 'Tool call' : `Tool call · ${item.name}`
    case 'tool-result': return item.failed === true ? 'Tool result (failed)' : 'Tool result'
    case 'error': return 'Turn error'
    case 'todo': return 'Todo'
    default: return item.kind
  }
}
