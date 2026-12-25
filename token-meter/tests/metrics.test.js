import test from 'node:test'
import assert from 'node:assert/strict'
import { total as charged } from '../../autopilot/run.js'
import { total, grouped, hitRate, short, calendar, collectModels, modelSpeed, taskTime, measure } from '../metrics.ts'

const tokens = { input: 100, output: 50, reasoning: 10, cache: { read: 1000, write: 100 } }
const step = {
  tokens, model: { providerID: 'local', id: 'fixture' },
  time: { created: 1000, firstToken: 3000, streamed: 4500, completed: 600000 },
  content: [{ type: 'reasoning', text: '0123456789' }],
}

test('AutoPilot and Token Meter agree on cache and reasoning costs', () => {
  assert.equal(total(tokens), 1260)
  assert.equal(charged(tokens), total(tokens))
  assert.equal(hitRate(tokens), '83%')
  assert.equal(short(2_500_000), '2,5 млн')
})

test('partial usage never crashes the meter or turns speed and totals into NaN', () => {
  const partial = { input: 10, output: 30 }
  for (const t of [partial, { ...partial, cache: { read: 10 } }, { reasoning: 4 }]) {
    assert.equal(total(t), charged(t))
  }
  assert.equal(grouped(undefined), '—')
  assert.equal(grouped(0), '0')
  assert.equal(hitRate(partial), '—')
  assert.equal(hitRate({ ...partial, cache: { read: 10 } }), '50%')
  assert.equal(measure({ ...step, tokens: partial }).value, 20)
  assert.equal(measure({ ...step, tokens: { input: 1 } }), undefined)
})

test('speed excludes tool time and marks hidden reasoning as an estimate', () => {
  assert.deepEqual(measure(step), { count: 60, ms: 1500, value: 40, estimated: false })
  assert.equal(measure({ ...step, content: [] }).estimated, true)
  const rows = []
  collectModels(rows, [step, { ...step, time: { ...step.time, streamed: 7500 } },
    { ...step, model: { ...step.model, providerID: 'second' } }])
  assert.deepEqual(rows.map(modelSpeed), [20, 40])
})

test('timer stops on idle and local dates account for daylight saving', () => {
  assert.deepEqual(taskTime({ busy: 2000, idle: 500 }, 67000), { running: true, text: '01:05' })
  assert.deepEqual(taskTime({ busy: 2000, idle: 3663000 }, 8000000), { running: false, text: '1:01:01' })
  const { days } = calendar(Date.UTC(2026, 2, 10, 17), ms => ms < Date.UTC(2026, 2, 8, 7) ? -18000 : -14400)
  assert.equal(days[4].to - days[4].from, 23 * 3600000)
})
