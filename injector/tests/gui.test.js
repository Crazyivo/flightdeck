import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'

const hooks = registerHooks({ resolve(name, context, next) {
  if (name === '@opencode/plugin') return { shortCircuit: true, url: 'data:text/javascript,export default {defineWindow: f => f}' }
  if (name === '@opencode/ui') return { shortCircuit: true, url: 'data:text/javascript,export default globalThis.injectorUI' }
  return next(name === './prompt' ? './prompt.ts' : name, context)
} })
globalThis.injectorUI = { row: (_, children) => children[0], frame: (p, children) => ({ ...p, icon: children[0] }),
  canvas: p => p, icon: (name, p) => ({ ...p, name }) }
const { default: setup } = await import('../gui/init.ts')
hooks.deregister()
delete globalThis.injectorUI

const original = '  почини кнопку 🛠\nна мобилке  '
const result = 'Исправь кнопку 🛠 в мобильной версии.'
const response = prompt => ({ ok: true, json: { output: { text: JSON.stringify({ prompt }) } } })
function signal() {
  const callbacks = []
  return { Connect: fn => callbacks.push(fn), fire: arg => callbacks.forEach(fn => fn(arg)) }
}

function desktop(t) {
  const h = { text: '', calls: [], writes: [], notices: [], live: true, agent: 'build',
    tab: { active: true, id: 'tab1', server: 'other', sessionId: 'one' },
    session: { id: 'one', directory: 'D:/project', serverId: 'other' },
    model: { providerId: 'provider', modelId: 'selected', variant: 'high' } }
  const notify = (_, text) => h.notices.push(text)
  const services = {
    Tabs: { List: () => [h.tab], Changed: signal() }, Sessions: { Routed: () => h.session, RoutedChanged: signal() },
    Toast: { Info: notify, Error: notify },
    Server: { IsLive: () => h.live, RpcAsync(...args) {
      const reply = Promise.withResolvers()
      h.calls.push({ args, ...reply })
      return reply.promise
    } },
    Composer: { Active: () => true, Text: () => h.text, Model: () => h.model, Directory: () => 'D:/draft', Agent: () => h.agent,
      Composing: () => !!h.ime, TextChanged: signal(), PickerChanged: signal(), Submitted: signal(), Focus() {},
      SetText(text) { h.writes.push(text); h.queued = text },
      SetSelection(a, b) { h.selection = [a, b] }, RevealCaret() {} },
  }
  // A late response may arrive even if the host attempted to cancel the RPC.
  globalThis.task = { spawn(fn) { return { promise: fn() } }, defer: fn => fn(), cancel() { h.cancelled = true } }
  t.after(() => { delete globalThis.task })
  const view = { Memo: (_, __, build) => build(), Handler: fn => fn, reducedMotion: true }
  setup({ GetService: name => services[name], AddCommand: cmd => { h.command = cmd.run },
    AddSlot(slot) {
      assert.equal(slot.at, 'composer.toolbar')
      h.button = () => slot.render(view, {})
      return { Withdraw() {} }
    } })
  return Object.assign(h, services, {
    type(text) { h.text = text; h.Composer.TextChanged.fire(text) },
    commit() {
      // Desktop batches the edit. The snapshot seen by SetText's caller can be stale.
      h.Composer.TextChanged.fire(h.queued)
      h.text = h.queued; delete h.queued
    },
  })
}

test('desktop queues the new draft, then the same button restores the exact original without another request', async t => {
  const h = desktop(t)
  assert.equal(h.button().disabled, true)
  h.type(original)
  const upgrade = h.button()
  assert.equal(upgrade.key, 'injector-upgrade'); assert.equal(upgrade.w, 28); assert.equal(upgrade.h, 28)
  assert.equal(h.calls.length, 0)
  upgrade.onPress(); upgrade.onPress(); h.command()
  assert.equal(h.button().key, 'injector-waiting'); assert.equal(h.button().disabled, true); assert.equal(h.button().icon.spin, false)
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].args, ['injector', 'improve', { text: original, model: { providerID: 'provider', id: 'selected', variant: 'high' } },
    { server: 'other', directory: 'D:/project', timeout: 90 }])
  h.calls[0].resolve(response(result)); await tick()
  assert.equal(h.text, original); assert.equal(h.queued, result)
  h.commit(); assert.deepEqual(h.selection, [result.length, result.length])
  const undo = h.button()
  assert.equal(undo.key, 'injector-undo'); assert.equal(undo.focusable, true)
  undo.onKey(); h.commit()
  assert.equal(h.text, original); assert.equal(h.calls.length, 1)
  assert.equal(h.button().key, 'injector-upgrade'); assert.deepEqual(h.notices, [])
})

test('a tab without a session can rewrite, but commands, missing models, IME and empty drafts never call a model', async t => {
  const h = desktop(t)
  h.session = null; delete h.tab.sessionId; h.Tabs.Changed.fire()
  for (const text of ['  ', ' /compact', '!echo', 'x'.repeat(12001), 'a\ufffc']) { h.type(text); h.command() }
  h.type(original); h.ime = true; h.command(); h.ime = false
  h.live = false; h.command(); h.live = true
  const model = h.model; h.model = null; h.command(); h.model = model
  assert.equal(h.calls.length, 0)
  h.command(); assert.equal(h.calls[0].args[3].directory, 'D:/draft')
  h.calls[0].resolve(response(result)); await tick(); h.commit()
  const undo = h.button()
  h.type('Ручная правка'); undo.onPress()
  assert.equal(h.text, 'Ручная правка'); assert.deepEqual(h.writes, [result])
})

test('edits, submission, route and model changes discard stale results even when the prompt looks identical', async t => {
  for (const change of [
    h => { h.type('другая задача'); h.type(original) },
    h => h.Composer.Submitted.fire({ sessionId: 'one' }),
    h => { h.tab.id = 'tab2'; h.Tabs.Changed.fire(); h.tab.id = 'tab1'; h.Tabs.Changed.fire() },
    h => { h.session.id = h.tab.sessionId = 'two'; h.Sessions.RoutedChanged.fire() },
    h => { h.session.serverId = h.tab.server = 'elsewhere'; h.Tabs.Changed.fire() },
    h => { h.model.variant = 'low'; h.Composer.PickerChanged.fire() },
    h => { h.model.providerId = 'other' }, h => { h.model.modelId = 'other' },
    h => { h.ime = true }, h => { h.agent = 'plan' }, h => { h.session.directory = 'D:/other' },
  ]) {
    const h = desktop(t)
    h.type(original); h.button().onPress(); change(h)
    h.calls[0].resolve(response(result)); await tick()
    assert.deepEqual(h.writes, [], String(change)); assert.deepEqual(h.notices, [])
  }
})

test('a cancelled request cannot replace a newer one or clear its undo', async t => {
  const h = desktop(t)
  h.type(original); h.button().onPress(); h.type('Следующий запрос'); h.button().onPress()
  assert.equal(h.cancelled, true)
  h.calls[1].resolve(response('Следующий запрос.')); await tick(); h.commit()
  h.calls[0].reject(Error('cancelled')); await tick()
  assert.equal(h.button().key, 'injector-undo'); h.button().onPress(); h.commit()
  assert.equal(h.text, 'Следующий запрос'); assert.deepEqual(h.notices, [])
})

test('unusable output and RPC errors preserve the draft and leave the button available', async t => {
  const h = desktop(t)
  h.type(original)
  for (const reply of [{ ok: false }, { ok: true, json: {} }, response('!command'), response(original), null]) {
    h.button().onPress()
    const call = h.calls.at(-1)
    if (reply) call.resolve(reply); else call.reject(Error('offline'))
    await tick(); assert.equal(h.button().key, 'injector-upgrade'); assert.equal(h.text, original)
  }
  assert.equal(h.notices.length, 5); assert.deepEqual(h.writes, [])
})
