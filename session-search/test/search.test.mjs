import assert from 'node:assert/strict'
import test from 'node:test'

import {
  parseLimit, parseQuery, parseScope, SearchInputError, searchSessionEvents,
} from '../search.js'

const text = value => ({ type: 'text', text: value })
const user = (seq, value, source = { kind: 'user' }) => ({
  type: 'user/message', seq, time: seq, data: { role: 'user', source, content: [text(value)] },
})
const assistant = (seq, content, turn = 1) => ({
  type: 'assistant/message', seq, time: seq, data: { turn, step: 1, message: { role: 'assistant', content } },
})
const toolCall = (seq, name, args, turn = 1, callId = `call-${seq}`) => ({
  type: 'tool/call', seq, time: seq, data: { turn, step: 1, callId, name, arguments: args },
})
const toolResult = (seq, value, turn = 1, error, callId = `call-${seq}`) => ({
  type: 'tool/result', seq, time: seq, data: {
    turn, step: 1,
    message: { role: 'tool', toolCallId: callId, content: [text(value)] },
    ...error === undefined ? {} : { error },
  },
})
const turnStart = (seq, turn) => ({ type: 'turn/start', seq, time: seq, data: { turn } })

function fixture() {
  return [
    turnStart(0, 1),
    user(1, '请找出部署命令'),
    user(2, '注入的部署上下文', { kind: 'runtime-context' }),
    assistant(3, [
      { type: 'reasoning', text: '先看看 logs 目录' },
      text('部署命令是 bash deploy.sh'),
      { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"echo hi"}' },
    ]),
    toolCall(4, 'bash', '{"command":"echo hi"}'),
    toolResult(5, 'hi output'),
    { type: 'turn/end', seq: 6, time: 6, data: { turn: 1, reason: { kind: 'error', error: { message: 'boom failure' } } } },
    { type: 'todo/write', seq: 7, time: 7, data: { todos: [{ status: 'pending', content: '发布后检查' }] } },
    toolCall(8, 'session_content_search', '{"query":"部署"}', 1, 'call-self'),
    toolResult(9, 'self search output 部署', 1, undefined, 'call-self'),
  ]
}

test('conversation scope searches human prompts and answers only', () => {
  const result = searchSessionEvents(fixture(), { query: '部署', scope: 'conversation' })
  assert.equal(result.total, 2)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.items.map(item => [item.seq, item.kind]), [[3, 'answer'], [1, 'prompt']])
  assert.equal(result.items[0].turn, 1)
  assert.equal(result.items[1].turn, 1)
  assert.match(result.items[0].snippet, /部署命令是 bash deploy\.sh/u)
})

test('all scope adds tools and injected context', () => {
  const result = searchSessionEvents(fixture(), { query: '部署', scope: 'all' })
  assert.deepEqual(result.items.map(item => [item.seq, item.kind]), [
    [9, 'tool-result'], [8, 'tool-call'], [3, 'answer'], [2, 'context'], [1, 'prompt'],
  ])
})

test('reasoning, tool output, errors, and todos are searchable in all scope', () => {
  const events = fixture()
  assert.equal(searchSessionEvents(events, { query: 'logs', scope: 'conversation' }).total, 0)
  const thought = searchSessionEvents(events, { query: 'logs', scope: 'all' })
  assert.deepEqual(thought.items.map(item => [item.seq, item.kind]), [[3, 'thought']])

  const output = searchSessionEvents(events, { query: 'hi output', scope: 'all' })
  assert.deepEqual(output.items.map(item => [item.seq, item.kind]), [[5, 'tool-result']])

  const failure = searchSessionEvents(events, { query: 'failure', scope: 'all' })
  assert.deepEqual(failure.items.map(item => [item.seq, item.kind]), [[6, 'error']])

  const todo = searchSessionEvents(events, { query: '检查', scope: 'all' })
  assert.deepEqual(todo.items.map(item => [item.seq, item.kind]), [[7, 'todo']])
})

test('multiple words are ANDed and matching is case-insensitive', () => {
  const events = fixture()
  assert.equal(searchSessionEvents(events, { query: '部署 bash', scope: 'conversation' }).total, 1)
  assert.equal(searchSessionEvents(events, { query: '部署 不存在的词', scope: 'conversation' }).total, 0)
  assert.equal(searchSessionEvents(events, { query: 'BASH DEPLOY', scope: 'conversation' }).items[0].matches, 2)
})

test('CJK substrings and regex characters are matched literally', () => {
  const events = [
    user(1, '今天把缓存清理掉了，明天再说'),
    user(2, 'literal a.*b here'),
  ]
  const hits = searchSessionEvents(events, { query: '缓存清', scope: 'conversation' })
  assert.equal(hits.total, 1)
  assert.equal(hits.items[0].seq, 1)
  const literal = searchSessionEvents(events, { query: 'a.*b', scope: 'conversation' })
  assert.equal(literal.total, 1)
  assert.equal(literal.items[0].seq, 2)
})

test('snippet keeps the matched token after collapsed whitespace', () => {
  const padding = `${'\n'.repeat(200)}${' '.repeat(200)}`
  const events = [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }, user(1, `${padding}部署命令 are here`)]
  const result = searchSessionEvents(events, { query: '部署命令', scope: 'conversation' })
  assert.equal(result.items[0].snippet, '部署命令 are here')
})

test('snippet adds ellipses when it clips either side', () => {
  const prefix = '前'.repeat(80)
  const suffix = '后'.repeat(200)
  const events = [user(1, `${prefix}关键字${suffix}`)]
  const result = searchSessionEvents(events, { query: '关键字', scope: 'conversation' })
  const snippet = result.items[0].snippet
  assert.ok(snippet.startsWith('…'))
  assert.ok(snippet.endsWith('…'))
  assert.ok(snippet.includes('关键字'))
})

test('results are newest first and same-event segments keep answer before reasoning', () => {
  const events = [
    { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
    assistant(1, [{ type: 'reasoning', text: 'same token' }, text('same token again')]),
    assistant(2, [text('same token newest')]),
  ]
  const result = searchSessionEvents(events, { query: 'same token', scope: 'all', limit: 10 })
  assert.deepEqual(result.items.map(item => [item.seq, item.kind]), [[2, 'answer'], [1, 'answer'], [1, 'thought']])
})

test('limit, total, and truncated are reported', () => {
  const result = searchSessionEvents(fixture(), { query: '部署', scope: 'all', limit: 2 })
  assert.equal(result.total, 5)
  assert.equal(result.truncated, true)
  assert.equal(result.items.length, 2)
  assert.equal(searchSessionEvents(fixture(), { query: '部署', scope: 'all', limit: 5 }).truncated, false)
})

test('a tool call and result carrying the tool name are excluded from tool searches', () => {
  const events = fixture()
  assert.ok(searchSessionEvents(events, { query: '部署', scope: 'all' }).items.some(item => item.kind === 'tool-call'))
  const excluded = searchSessionEvents(events, {
    query: '部署', scope: 'all', excludeToolName: 'session_content_search',
  })
  assert.equal(excluded.items.some(item => item.seq === 8 || item.seq === 9), false)
  assert.equal(excluded.total, 3)
})

test('a user message before any turn has no turn number', () => {
  const events = [user(1, 'before turns 你好')]
  const result = searchSessionEvents(events, { query: '你好', scope: 'conversation' })
  assert.equal(result.items[0].turn, null)
})

test('assistant tool-call blocks and image blocks are not duplicate text', () => {
  const events = [assistant(1, [
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"unique-arg"}' },
    { type: 'image', attachment: {} },
    text('visible answer'),
  ])]
  assert.equal(searchSessionEvents(events, { query: 'unique-arg', scope: 'all' }).total, 0)
  assert.equal(searchSessionEvents(events, { query: 'visible answer', scope: 'all' }).total, 1)
})

test('query and scope validation fail with stable codes', () => {
  for (const bad of ['', '   ', 'x'.repeat(201), 42]) {
    assert.throws(() => parseQuery(bad), error => error instanceof SearchInputError && error.code === 'invalid-query')
  }
  assert.deepEqual(parseQuery('  Foo   bar FOO '), { query: 'Foo   bar FOO', tokens: ['foo', 'bar'] })
  assert.equal(parseScope(undefined), 'conversation')
  assert.equal(parseScope('all'), 'all')
  assert.throws(() => parseScope('other'), error => error instanceof SearchInputError && error.code === 'invalid-scope')
  assert.throws(() => searchSessionEvents(fixture(), { query: '  ' }), /query is empty/u)
})

test('limit is clamped to 1..100 with a fallback', () => {
  assert.equal(parseLimit(undefined), 50)
  assert.equal(parseLimit(undefined, 15), 15)
  assert.equal(parseLimit(0), 1)
  assert.equal(parseLimit(-10), 1)
  assert.equal(parseLimit(999), 100)
  assert.equal(parseLimit(3.7), 3)
  assert.equal(parseLimit('7'), 7)
  assert.equal(parseLimit('nope', 15), 15)
})
