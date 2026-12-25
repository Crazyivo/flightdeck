import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { test } from 'node:test'
import { benchmark, format, score, withFixture } from './benchmark.mjs'

test('score distinguishes omissions, duplicates, wrong order and noise from a correct empty result', () => {
  const tasks = [
    { id: 'pair', expected: ['a', 'b'] }, { id: 'tie', expected: ['c', 'd'], first: 'd' },
    { id: 'miss', expected: ['e'] }, { id: 'quiet', expected: [] }, { id: 'noise', expected: [] },
  ]
  const { details, ...totals } = score(tasks, [['a', 'a', 'x'], ['c', 'd'], [], [], ['y']])
  assert.deepEqual(totals, { hits: 3, misses: 2, extras: 3, top1: 1, quiet: 1 })
  assert.deepEqual(details[0].extra, ['a', 'x'])
  assert.deepEqual(details[0].missing, ['b'])
})

test('the temporary project is removed even if measurement fails', async () => {
  let directory
  await assert.rejects(withFixture(async dir => {
    directory = dir
    assert((await stat(dir)).isDirectory())
    throw Error('measurement failed')
  }), /measurement failed/)
  await assert.rejects(stat(directory), { code: 'ENOENT' })
})

test('all modes time the same queries and both index states preserve relevance', async t => {
  const report = await benchmark(2)
  const { linear, cold, warm } = report.results
  for (const mode of [linear, cold, warm]) {
    assert.equal(mode.samples, report.queries.length * 2)
    assert(Number.isFinite(mode.p95Ms) && mode.p95Ms >= mode.p50Ms && mode.p50Ms >= 0)
    assert.deepEqual(mode.details.map(d => d.id), report.queries.map(q => q.id))
    assert(mode.details.every(d => d.actual.length <= report.limit))
  }
  assert.deepEqual(linear.details.find(d => d.id === 'exact').actual, ['src/checkout/cart.js'])
  assert(linear.misses > 0 && linear.extras > 0)
  assert.deepEqual(warm.details, cold.details)
  assert.equal(warm.hits, 14)
  assert.equal(warm.misses, 0)
  assert.equal(warm.top1, 12)
  assert.equal(warm.quiet, 6)
  const { samples, paths, basenameMs, recursiveMs, rootOnlyMs } = report.components
  assert.equal(samples, 2); assert.equal(paths, 1500)
  for (const ms of [basenameMs, recursiveMs, rootOnlyMs]) assert(Number.isFinite(ms) && ms >= 0)
  for (const { id, extra } of warm.details) assert.deepEqual(extra, [], id)
  assert.deepEqual(JSON.parse(format(report, true)), report)
  assert.match(format(report), /Время ИИ не измеряется/)
  assert.match(format(report), /p50\/p95/)
  assert.match(format(report), /1500 путей/)
  t.diagnostic(format(report))
})
