import test from 'node:test'
import assert from 'node:assert/strict'
import { total as charged } from '../../autopilot/run.js'
import { total, grouped, hitRate, short, calendar, collectModels, modelSpeed, taskTime, measure } from '../metrics.ts'
import { activityDays, aggregate, charge, change, dollars, expenses, modelKey, money, parseTariff, taskCharge, taskRows } from '../metrics.ts'
import { activity, chatCharge, loadActivity, measured, unionTime } from '../metrics.ts'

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

const prices = { [modelKey(step.model)]: { input: 4, output: 6, read: 1, write: 5 } }
test('tariffs: actual receipts, explicit free use, unpriced steps, reasoning and net cache savings', () => {
  const rate = parseTariff([' 4 ', '6,00', '1.0', '5'])
  assert.deepEqual(rate, prices[modelKey(step.model)])
  for (const bad of ['-1', 'Infinity', '3e7', '', '0,', '0.0.1']) assert.equal(parseTariff([bad, '1', '1', '1']), undefined)
  assert.equal(money(charge({ ...step, cost: 0 }, {})), '—')
  assert.equal(money(charge(step, { [modelKey(step.model)]: parseTariff(['0', '0', '0', '0']) })), '≈$0,00')
  assert.equal(charge({ ...step, cost: 1.42 }, prices).usd, 1.42)
  assert.equal(money(charge({ ...step, cost: 1.42 }, prices)), '$1,42')
  assert.equal(charge(step, prices).saved, .0029)
  assert.equal(charge(step, prices).usd, .00226)
  assert.equal(dollars(0.000001), '<$0,0001')
  assert.equal(dollars(12000.21), '$12 000,21')
  assert.equal(change(50, 100), '-50%')
  assert.equal(change(1, 0), '—')
  const other = { ...step, model: { ...step.model, providerID: 'other' } }
  assert.equal(money(expenses({ models: [other, step] }, prices)), 'от $0,0023')
  assert.equal(money(expenses({ models: [other, step], cost: 2 }, prices)), 'от $2,00')
  assert.equal(money(expenses({ models: [step], cost: .001 }, prices)), '$0,0010')
  assert.equal(money(expenses({ models: [{ ...step, cost: 1 }, step], cost: 1 }, prices)), '≈$1,00')
  assert.equal(money({ known: 1, unknown: 1, usd: 0 }), '—')
  assert.equal(taskCharge([step, other], 1001, prices, false).known, 0)
  assert.equal(taskCharge([step], 1000, prices, true).unknown, 1)
})

test('context prices count prompt and cache per step, never output or cumulative chat size', () => {
  const model = step.model
  const rates = { [modelKey(model)]: { input: 2, output: 5, read: 1, write: 3,
    tiers: [{ over: 100, input: 4, output: 10, read: 2, write: 6, reasoning: 12 }] } }
  const entry = { ...step, type: 'assistant', tokens: { input: 90, cache: { read: 6, write: 4 }, output: 20, reasoning: 10 } }
  const long = { ...entry, tokens: { ...entry.tokens, input: 91 } }
  assert.equal(charge(entry, rates, true).usd, 348 / 1e6)
  assert.equal(charge(long, rates, true).usd, 720 / 1e6)
  assert.equal(charge({ ...long, cost: 9 }, rates, true).usd, 9)
  assert.equal(chatCharge(long, rates).usd, 350 / 1e6)
  assert.equal(expenses({ models: [{ ...long, steps: 1 }] }, rates).usd, 720 / 1e6)
  assert.equal(taskCharge([long], 0, rates, false).usd, 720 / 1e6)
  assert.equal(chatCharge({}, rates, [entry, long]).usd, 348 / 1e6 + 720 / 1e6)
})

test('month lengths, leap days, year boundaries and a sparse 35-day activity window', () => {
  for (const year of [2000, 2025, 2028, 2100]) for (let m = 0; m < 12; m++) {
    const end = Date.UTC(year, m + 1, 0), cal = calendar(end, () => 0)
    assert.equal(cal.monthStart, Date.UTC(year, m, 1))
    assert.equal(cal.priorMonth, Date.UTC(year, m - 1, 1))
    assert.equal(cal.priorEnd, Math.min(cal.monthStart, cal.priorMonth + cal.elapsed * 86400000))
    assert.equal(cal.length, new Date(end).getUTCDate()); assert.equal(cal.elapsed, cal.length)
    const cells = activityDays(end, [0, 3, 34, 35].map(n => ({ date: new Date(end - n * 86400000).toISOString().slice(0, 10), steps: n + 1 })))
    assert.equal(cells.length, 35); assert.deepEqual(cells.filter(Boolean), [35, 4, 1])
  }
})

test('separate variants collect errors and first token time, including failed-only models', () => {
  const rows = []
  collectModels(rows, [step, { ...step, error: {} }, { model: { ...step.model, variant: 'max' }, error: {} }])
  assert.equal(rows.length, 2); assert.equal(rows[0].attempts, 2); assert.equal(rows[0].failed, 1)
  assert.equal(rows[0].wait / rows[0].waits, 2000); assert.equal(modelSpeed(rows[1]), 0)
})

test('project and chat totals count Swarm, native agents and nested children once, in arbitrary order', () => {
  const base = { ...step, projectID: 'project', location: { directory: 'E:\\Demo' }, time: { busy: 1000, idle: 5000 } }
  const chat = { ...base, id: 'a', agent: 'autopilot', cost: 3 }
  const worker = { ...base, id: 'b', metadata: { swarmOwner: 'a' }, title: 'Swarm · Ревью · Итоговые изменения', cost: 2 }
  const helper = { ...base, id: 'c', parentID: 'b', cost: 1, location: { directory: 'e:/demo/' } }
  const { projects, agents, top, roles } = aggregate([helper, worker, chat, worker], prices, 8000, 'b')
  assert.equal(projects.length, 1); assert.equal(projects[0].count, 1); assert.equal(projects[0].bill.usd, 6)
  assert.equal(projects[0].ms, 4000); assert.equal(projects[0].project, 'project')
  assert.deepEqual(roles.map(r => r.name), ['AutoPilot', 'Ревьюер Swarm', 'Подагенты'])
  assert.equal(agents.length, 3); assert.equal(agents[0].name, 'AutoPilot'); assert.match(agents[1].name, /^Ревью/)
  assert.equal(top.length, 1); assert.equal(top[0].bill.usd, 6); assert.equal(top[0].tokens, total(tokens) * 3)
  const other = { ...base, id: 'd', location: { directory: 'E:/Other' } }
  assert.ok(aggregate([chat, other], prices, 9000, 'a').projects.every(p => !p.project))
})

test('mixed model history uses each step price, includes compaction and flags unseen charges', () => {
  const entries = [{ ...step, type: 'assistant' }, { ...step, type: 'compaction', cost: 2, model: { providerID: 'b', id: 'alt' } }]
  const chat = { ...step, tokens: { input: 2520 } }
  assert.equal(chatCharge(chat, prices, entries).usd, 2.00226)
  assert.equal(chatCharge(chat, prices, entries).unknown, 0)
  assert.equal(chatCharge(chat, prices, entries.slice(0, 1)).unknown, 1)
  assert.equal(money(chatCharge({ ...chat, cost: 7 }, prices, entries)), '$7,00')
  assert.equal(taskRows(entries, prices, false)[0].tokens, 2520)
})

test('inherited Swarm metadata never moves a native child to another team or role', () => {
  const main = { id: 'a', cost: 3 }, other = { id: 'b', cost: 2 }
  const worker = { id: 'w', cost: 1, metadata: { swarmOwner: 'a' } }
  const child = { id: 'c', parentID: 'w', cost: 1, metadata: { swarmOwner: 'b' } }
  const { top, roles, agents } = aggregate([child, other, main, worker], {}, 0, 'a')
  assert.deepEqual(top.map(r => r.bill.usd), [5, 2])
  assert.deepEqual(roles.map(r => r.name), ['Координаторы Swarm', 'Основные чаты', 'Подагенты', 'Исполнители Swarm'])
  assert.equal(agents.find(r => r.id === 'c').detail, 'Подагент')
})

test('project time merges steering and overlapping work, excludes gaps, and counts only main prompts', () => {
  const main = { id: 'm', time: { busy: 70, idle: 90 } }, worker = { id: 'w', metadata: { swarmOwner: 'm' }, time: { busy: 75, idle: 95 } }
  const times = new Map([['m', activity(main, [70, 20, 10], [90, 55, 40])], ['w', activity(worker, [75], [95])]])
  const row = aggregate([main, worker], {}, 200, 'm', times).projects[0]
  assert.equal(row.prompts, 3); assert.equal(row.ms, 55); assert.ok(row.measured)
  assert.equal(unionTime([[20, 55], [0, 50], [60, 70], [10, 30]]), 65)
  assert.equal(measured({ ...main, time: { busy: 95 } }, times), undefined)
})

test('project requests paginate by cursor with no repeated order and retain only counts and timestamps', async () => {
  const calls = []
  const api = { EncodeUri: encodeURIComponent, async RequestAsync(method, path, body, {server}) {
    calls.push(path); assert.equal(server, 'fixture')
    if (path.includes('type=idle')) return { ok: true, json: { data: [{ time: { created: 110 } }] } }
    const next = path.includes('cursor=next')
    return { ok: true, json: { cursor: {next:'next'}, data: Array.from({ length:next ? 1 : 50 }, (_, i) => ({ text: 'private', time:{created:next ? 1 : 100-i} })) } }
  } }
  const result = await loadActivity({ id: '1' }, api, 'fixture', () => true)
  assert.equal(result.prompts, 51); assert.deepEqual(result.spans, [[1, 110]])
  assert.equal(calls.length, 3); assert.doesNotMatch(calls[1], /order=/); assert.doesNotMatch(JSON.stringify(result), /private/)
  await assert.rejects(loadActivity({ id: '1' }, api, 'fixture', () => false), /cancelled/)
  assert.equal(calls.length, 3)
})

test('task history respects prompt boundaries and marks the oldest partial task', () => {
  const entry = (id, type, cost) => ({ ...step, type, id, cost })
  const rows = taskRows([entry('1', 'assistant', 2), entry('2', 'user'), entry('3', 'assistant', 3), entry('4', 'assistant', 4)], {}, true)
  assert.equal(rows.length, 2); assert.equal(rows[0].bill.usd, 7); assert.equal(rows[0].bill.unknown, 1)
  assert.equal(rows[1].id, '2'); assert.equal(rows[1].bill.usd, 2)
})
