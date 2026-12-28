import assert from 'node:assert/strict'
import test from 'node:test'

import { tokenCostProjection } from '../index.js'

const usage = (inputTokens, outputTokens) => ({ inputTokens, outputTokens })
const usageChunk = (value) => ({ type: 'chunk', time: 0, chunk: { type: 'usage', usage: value } })
const finishChunk = { type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } }

function start() {
  let state = tokenCostProjection.init()
  state = tokenCostProjection.apply(state, {
    type: 'request/header',
    data: { header: { config: { provider: 'gateway', model: 'gpt-6.2-astra' } } },
  })
  return state
}

function totals(state) {
  const result = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const route of Object.values(state.routes)) {
    for (const key of Object.keys(result)) result[key] += route[key]
  }
  return result
}

function attempt(state, inputTokens, outputTokens, { finished = false, step = 1 } = {}) {
  return tokenCostProjection.apply(state, {
    type: 'assistant/attempt',
    data: {
      turn: 1,
      step,
      stream: [
        usageChunk(usage(inputTokens, outputTokens)),
        ...finished ? [finishChunk] : [],
      ],
    },
  })
}

function message(state, inputTokens, outputTokens, { step = 1, id = 'message-1' } = {}) {
  return tokenCostProjection.apply(state, {
    type: 'assistant/message',
    data: {
      turn: 1,
      step,
      message: {
        id,
        source: { provider: 'message-provider', model: 'message-model' },
      },
      usage: usage(inputTokens, outputTokens),
      stream: [],
    },
  })
}

test('0.4 finished attempts close the replacement slot and the next attempt adds', () => {
  let state = start()
  state = attempt(state, 100, 20, { finished: true })
  assert.deepEqual(totals(state), { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 })
  assert.equal(state.last, null)

  state = attempt(state, 50, 10)
  assert.deepEqual(totals(state), { input: 150, output: 30, cacheRead: 0, cacheWrite: 0 })
})

test('an unfinished attempt still replaces the prior same-step sample', () => {
  let state = start()
  state = attempt(state, 100, 20)
  assert.notEqual(state.last, null)
  state = attempt(state, 50, 10)
  assert.deepEqual(totals(state), { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 })
})

test('llm/retry-started opens a new cumulative slot after an unfinished attempt', () => {
  let state = start()
  state = attempt(state, 100, 20)
  state = tokenCostProjection.apply(state, {
    type: 'llm/retry-started',
    data: { turn: 1, step: 1 },
  })
  assert.equal(state.last, null)
  state = attempt(state, 50, 10)
  assert.deepEqual(totals(state), { input: 150, output: 30, cacheRead: 0, cacheWrite: 0 })
})

test('an assistant message after a finished attempt adds, but replaces an unfinished one', () => {
  let state = start()
  state = attempt(state, 100, 20, { finished: true })
  state = message(state, 50, 10)
  assert.deepEqual(totals(state), { input: 150, output: 30, cacheRead: 0, cacheWrite: 0 })
  assert.equal(state.turns['1'].messageId, 'message-1')
  assert.deepEqual(
    Object.values(state.turns['1'].routes).map(route => [route.provider, route.model, route.input, route.output]),
    [
      ['gateway', 'gpt-6.2-astra', 100, 20],
      ['message-provider', 'message-model', 50, 10],
    ],
  )

  let replaced = start()
  replaced = attempt(replaced, 100, 20)
  replaced = message(replaced, 50, 10)
  assert.deepEqual(totals(replaced), { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 })
})

test('the payload version changes when an older projection shape is replaced', () => {
  assert.equal(tokenCostProjection.stateVersion, 3)
  assert.equal(tokenCostProjection.init().last, null)
})
