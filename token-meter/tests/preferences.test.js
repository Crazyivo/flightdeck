import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import { modelKey } from '../metrics.ts'

const stack = (_, items) => items.flat(Infinity).filter(Boolean)
globalThis.meterUI = { row: stack, col: stack, text: text => ({ text }), icon: () => null,
  button: props => props, field: props => props, switch: props => props }
const hooks = registerHooks({ resolve(name, ctx, next) {
  if (name === '@opencode/ui') return { shortCircuit: true, url: 'data:text/javascript,export default globalThis.meterUI' }
  return next(['./panels', './metrics'].includes(name) ? name + '.ts' : name, ctx)
} })
const { preferences } = await import('../preferences.ts')
hooks.deregister()
delete globalThis.meterUI

const session = { serverId: 'local', directory: 'D:/work', providerId: 'fixture', modelId: 'a' }
const model = { providerID: session.providerId, id: session.modelId }, key = modelKey(model)
const rate = { input: 1, output: 4, read: .25, write: 1 }
const release = { supported: true, current: '0.12.0', version: '0.12.1', available: true, queued: false, safe: true,
  rows: [{ id: 'mirofish', version: '1.0.0', latest: '1.1.1', managed: false, outdated: true }] }

function window(t, saved = {}) {
  const h = { saved, session: { ...session }, ops: [], notices: [], now: 1000, update: release, editors: [] }
  const view = { Handler: f => f }
  const services = {
    Store: { Value(name, initial) { return { Get: () => saved[name] ?? initial, Set: data => { saved[name] = structuredClone(data) }, Changed: { Connect() {} } } } },
    System: { Now: () => h.now }, Sessions: { Routed: () => h.session },
    Toast: { Show: spec => h.notices.push(spec), Success: title => h.success = title, Error: (_, error) => h.error = error },
    Server: { IsLocal: () => h.session?.serverId === 'local', IsLive: () => !h.disconnected,
      async RpcAsync(id, op, input, options) {
        assert.equal(id, 'token-meter'); assert.deepEqual(input, {}); assert.equal(options.directory, session.directory)
        h.ops.push(op)
        const output = op === 'updates' ? await h.update : op === 'prices' ? await (h.response ?? { rows: [{ model, rate }] }) : { queued: true }
        return { ok: !h.failed, json: { output: structuredClone(output) } }
      } },
  }
  globalThis.task = { spawn: run => run(), delay: (seconds, run) => { h.timer = { seconds, run } } }
  t.after(() => { delete globalThis.task })
  const prefs = preferences({ GetService: name => services[name], CreateEditor() {
    let text = ''
    const editor = { SetText: value => text = value, Text: () => text }
    h.editors.push(editor); return editor
  } }, () => {}, () => h.opened = true)
  h.prefs = prefs
  h.control = name => (name.startsWith('field-') ? prefs.settings(view, false) : ['save', 'clear'].includes(name)
    ? prefs.tariff(view, h.session) : prefs.settings(view, true)).find(row => row.key === 'meter-' + name)
  h.toggle = (name, checked) => h.control(name).onChange({ checked })
  return h
}

test('indicators and per-server rates restore from plain stored values; reset restores the catalog', async t => {
  const h = window(t)
  h.prefs.load(); await tick()
  h.toggle('field-speed', false); h.toggle('field-context', true)
  h.prefs.edit(h.session)
  assert.equal(h.editors[0].Text(), '1')
  h.editors[0].SetText('-1'); h.control('save').onPress(); assert.equal(h.saved.prices, undefined)
  h.editors[0].SetText('2,5'); h.control('save').onPress()
  const reopened = window(t, JSON.parse(JSON.stringify(h.saved)))
  assert.equal(reopened.control('field-speed').checked, false); assert.equal(reopened.control('field-context').checked, true)
  assert.equal(reopened.prefs.prices('local')[key].input, 2.5); assert.equal(reopened.prefs.prices('remote')[key], undefined)
  reopened.prefs.load(); await tick(); reopened.prefs.edit(reopened.session)
  assert.equal(reopened.editors[0].Text(), '2.5'); reopened.control('clear').onPress()
  assert.deepEqual(reopened.prefs.prices('local')[key], rate)
  for (const name of ['wait', 'cache', 'tokens', 'timer', 'context']) reopened.toggle('field-' + name, false)
  assert.ok(reopened.control('field-cost').disabled)
})

test('a late catalog fills the open form, preserves edits and restores live pricing after reset', async t => {
  const h = window(t), gate = Promise.withResolvers()
  const reference = { ...rate, source: 'openai', tiers: [{ ...rate, over: 123, input: 2 }] }
  h.response = gate.promise
  h.prefs.load(); h.prefs.edit(h.session)
  assert.equal(h.editors[0].Text(), '')
  gate.resolve({ rows: [{ model, rate: reference }] }); await tick()
  assert.deepEqual(h.editors.map(e => e.Text()), ['1', '4', '0.25', '1'])
  assert.ok(h.prefs.tariff({ Handler: f => f }, h.session).some(x => x.text === 'Models.dev'))
  h.editors[0].SetText('9,5')
  const newer = { ...reference, input: 7 }
  h.response = { rows: [{ model, rate: newer }] }
  h.prefs.load(false); await tick()
  assert.equal(h.editors[0].Text(), '9,5')
  h.control('save').onPress()
  assert.deepEqual(h.prefs.prices('local')[key], { ...rate, input: 9.5 })
  h.now += 86400000; h.timer.run(); await tick()
  assert.equal(h.editors[0].Text(), '9.5')
  assert.equal(h.ops.filter(op => op === 'prices').length, 3)
  h.control('clear').onPress()
  assert.deepEqual(h.prefs.prices('local')[key], newer)
  assert.equal(h.editors[0].Text(), '7')
})

test('old server prices never fill the form for a new server', async t => {
  const h = window(t), gate = Promise.withResolvers()
  h.response = gate.promise; h.prefs.load()
  h.session = { ...session, serverId: 'remote' }; h.response = { rows: [] }
  h.prefs.load(); h.prefs.edit(h.session)
  gate.resolve({ rows: [{ model, rate }] }); await tick()
  assert.equal(h.prefs.prices('remote')[key], undefined)
  assert.equal(h.editors[0].Text(), '')
})

test('notify once per release, respect the 12-hour interval, never install by default', async t => {
  const h = window(t)
  assert.equal(h.timer.seconds, 8); h.timer.run(); await tick()
  assert.equal(h.timer.seconds, 3600); assert.deepEqual(h.ops, ['updates'])
  assert.equal(h.notices[0].description, 'MiroFish'); h.notices[0].actions[0].run(); assert.ok(h.opened)
  const next = window(t, structuredClone(h.saved))
  next.now += 12 * 3600000 - 1; next.timer.run(); await tick(); assert.deepEqual(next.ops, [])
  next.now++; next.timer.run(); await tick(); assert.deepEqual(next.ops, ['updates']); assert.equal(next.notices.length, 0)
  next.control('install').onPress(); await tick(); assert.equal(next.success, 'FlightDeck'); assert.ok(!next.control('install'))
})

test('notification opt-out stops automatic checks; manual checks and opt-in installation are independent', async t => {
  const h = window(t)
  h.toggle('notify', false); h.prefs.showUpdates(); h.timer.run(); await tick(); assert.deepEqual(h.ops, [])
  h.control('check').onPress(); await tick(); assert.deepEqual(h.ops, ['updates']); assert.deepEqual(h.notices, [])
  h.toggle('auto', true); await tick(); assert.deepEqual(h.ops, ['updates', 'updates', 'schedule'])
  const next = window(t, structuredClone(h.saved))
  assert.equal(next.control('notify').checked, false); assert.equal(next.control('auto').checked, true)
  for (const status of [{ queued: true }, { safe: false }, { supported: false }, { available: false, offline: true }]) {
    next.update = { ...release, ...status }; next.prefs.check(true); await tick()
  }
  assert.deepEqual(next.ops, Array(4).fill('updates')); assert.deepEqual(next.notices, [])
})

test('ignore late update replies after leaving the local server or disabling auto-install', async t => {
  for (const remote of [false, true]) {
    const h = window(t), gate = Promise.withResolvers()
    h.update = gate.promise; h.toggle('auto', true)
    if (remote) h.session.serverId = 'remote'
    else h.toggle('auto', false)
    gate.resolve(release); await tick(); h.prefs.check(); await tick()
    assert.deepEqual(h.ops, ['updates']); assert.equal(h.notices.length, remote ? 0 : 1)
  }
})

test('an older standalone plugin gets an alert even on the latest pack, without an install action', async t => {
  const h = window(t)
  h.update = { ...release, version: release.current, available: false }
  h.toggle('auto', true); await tick()
  assert.ok(h.prefs.hasUpdate()); assert.equal(h.control('install'), undefined)
  assert.equal(h.notices[0].title, 'Есть устаревшие плагины'); assert.deepEqual(h.ops, ['updates'])
})

test('disconnect during a check leaves the next local check eligible; queued releases stay quiet', async t => {
  const h = window(t), gate = Promise.withResolvers()
  h.update = gate.promise; h.toggle('auto', true); h.disconnected = true
  gate.resolve(release); await tick()
  assert.deepEqual(h.ops, ['updates']); assert.equal(h.saved['last-check'], 0)
  h.update = { ...release, queued: true }; h.disconnected = false; h.prefs.check(); await tick()
  assert.deepEqual(h.ops, ['updates', 'updates']); assert.equal(h.notices.length, 0)
  assert.ok(!h.control('install') && !h.prefs.hasUpdate())
})
