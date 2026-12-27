import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate as tick } from 'node:timers/promises'
import { Team } from '../team.js'

// Run the window entry point and its handlers without a native Desktop window.
const node = (props, children = []) => [props, ...children].flat(Infinity).filter(Boolean)
const ui = { frame: node, col: node, row: node, canvas: node, dropZone: node, dragItem: node,
  text: text => ({ text }), icon: icon => ({ icon }), box: p => p, button: p => p, iconButton: p => p, field: p => p,
  virtualList: p => node(p, Array.from({ length: p.count }, (_, i) => p.renderRow(i))) }
const hooks = registerHooks({ resolve(name, context, next) {
  if (name === '@opencode/plugin') return { shortCircuit: true, url: 'data:text/javascript,export default {defineWindow: f => f}' }
  if (name === '@opencode/ui') return { shortCircuit: true, url: 'data:text/javascript,export default globalThis.swarmUI' }
  return next(['./map', './state', './panel'].includes(name) ? name + '.ts' : name, context)
} })
globalThis.swarmUI = ui
const { default: setup } = await import('../gui/init.ts')
const { fixture, empty } = await import('../gui/state.ts')
const { orbit } = await import('../gui/map.ts')
delete globalThis.swarmUI
hooks.deregister()

test('1–9 agents: hit areas and captions fit the canvas and clear each other and the coordinator', () => {
  for (const width of [220, 279, 280, 319, 320, 339, 340, 459, 460, 532, 716]) {
    for (const available of [0, 325, 511, 960]) for (let count = 1; count <= 9; count++) {
      const { x, y, height, size, hub, points } = orbit(count, width, available)
      const boxes = [{ x, y: y - hub / 2, w: Math.max(84, hub), h: hub + 24 }]
      assert.equal(points.length, count)
      for (const p of points) {
        const top = p.y - size / 2
        assert.ok(p.w >= Math.max(60, size) && p.x >= p.w / 2 && p.x + p.w / 2 <= width && top >= 0 && top + p.h <= height)
        for (const b of boxes) assert.ok(Math.abs(p.x - b.x) >= (p.w + b.w) / 2 || top + p.h <= b.y || b.y + b.h <= top,
          `overlap: ${count} agents at ${width} × ${available}`)
        boxes.push({ ...p, y: top })
      }
    }
  }
})

function signal() {
  const listeners = []
  let version = 0
  return { Connect: fn => listeners.push(fn), Version: () => version, Fire(event) { version++; listeners.forEach(fn => fn(event)) } }
}

async function desktop(t, board = fixture()) {
  const h = { session: { id: 'one', serverId: 'local', directory: 'D:\\project' }, board, calls: [], text: '', width: 532,
    now: 100_000, timers: [], reads: 0,
    view: { dark: true, reducedMotion: false, Memo: (_, __, render) => render(), Handler: fn => fn } }
  const changed = signal(), routed = signal()
  const services = {
    System: { Now: () => h.now },
    Sessions: { Routed: () => h.session, RoutedChanged: routed, SetOwner() {} },
    Server: { IsLive: () => true, Connected: signal(), OnEvent: name => name === 'rpc.swarm.changed' ? changed : signal(),
      async RpcAsync(plugin, method, input, options) {
        assert.equal(plugin, 'swarm')
        if (method === 'state') h.reads++
        if (method === 'change') h.calls.push({ ...input, server: options.server })
        return { ok: true, json: { output: { ...await (h.reply ?? h.board), sessionID: input.sessionID } } }
      } },
    Layout: { OpenPanel() {}, RegionOpen: () => true, ClosePanel() {} },
    Composer: { Submitted: signal(), Focus() { h.focus = 'chat' } },
  }
  const editor = { Version: () => 0, Text: () => h.text, SetText(text) { h.text = text }, Focus() { h.focus = 'note' } }
  globalThis.task = { spawn: fn => fn(), defer: fn => fn(), delay(seconds, fn) {
    assert.equal(seconds, 1); h.timers.push(fn); return fn
  } }
  t.after(() => { delete globalThis.task })
  setup({ GetService: key => services[key], CreateSignal: signal, CreateEditor: () => editor, AddCommand() {},
    AddSlot: () => ({ Withdraw() {} }), AddPanel(def) {
      h.render = () => def.render(h.view, { sessionId: h.session.id, width: h.width, height: 780, placement: 'side' })
    } })
  h.find = key => h.render().find(p => p.key === key)
  h.texts = () => h.render().map(p => p.text).filter(Boolean).join('\n')
  h.advance = ms => { h.now += ms; h.timers.splice(0).forEach(fn => fn()) }
  h.press = key => h.find(key).onPress()
  h.update = async data => {
    h.board = { ...h.board, ...data, version: h.board.version + 1 }
    changed.Fire({ serverId: h.session.serverId, data: { sessionID: h.session.id } }); await tick()
  }
  h.route = async id => { h.session = { ...h.session, id }; routed.Fire(); await tick() }
  await tick()
  return h
}

test('the panel binds pause and resume to this chat and exposes criteria, memory and effort on narrow screens', async t => {
  const h = await desktop(t, fixture(100000)); h.width = 290
  h.press('tab-board'); assert.match(h.texts(), /Сохранить позицию прокрутки/); assert.match(h.texts(), /Память команды/)
  h.press('tab-map'); h.press('member-cache'); assert.match(h.texts(), /Effort · XHIGH/)
  h.board.phase = 'paused'; h.press('swarm-pause'); await tick()
  assert(!h.find('swarm-note')); assert(!h.find('swarm-stop')); assert(!h.find('swarm-pause'))
  const resume = h.find('swarm-resume'); resume.onPress(); await tick(); await h.route('two'); resume.onPress()
  assert.deepEqual(h.calls.map(c => [c.sessionID, c.op]), [['one','pause'],['one','resume']])
})

test('history previews real posts while status stays live, and resumes following the newest message', async t => {
  const h = await desktop(t)
  h.press('prev-post')
  assert.ok(h.find('post-8'))
  const people = structuredClone(h.board.people)
  people[3].activity = 'Читает файл'
  await h.update({ people, posts: [...h.board.posts, { kind: 'message', from: 'cache', to: ['core'], text: 'Новое' }] })
  assert.ok(h.find('post-8')); assert.match(h.find('member-cache').label, /Читает файл/)
  h.find('post-track').onPointerDown({ nx: 0 })
  assert.equal(h.find('prev-post').disabled, true)
  h.find('post-track').onPointerMove({ nx: .5, buttons: 1 })
  assert.ok(h.find('post-5'))
  h.press('last-post'); assert.equal(h.find('next-post').disabled, true)
  await h.update({ posts: [...h.board.posts, h.board.posts[0]] })
  assert.ok(h.find('post-11')); assert.deepEqual(h.calls, [])
})

test('an agent named links stays addressable; keyboard navigation and drag return to the dependency graph', async t => {
  const board = fixture()
  board.people.push({ ...board.people[0], name: 'links', focus: 'Ссылки' })
  const h = await desktop(t, board)
  h.find('tab-map:links').onKey()
  h.find('drop-links').onDrop()
  assert.equal(h.focus, 'note'); assert.equal(h.find('back').text, 'Связи')
  h.text = 'Проверь ссылки'; h.press('send-note'); await tick()
  assert.deepEqual(h.calls, [{ server: 'local', sessionID: 'one', op: 'post', to: 'links', text: 'Проверь ссылки' }])
  h.press('back'); assert.match(h.find('tab-map:links').label, /выбрано/)
  assert.equal(h.find('swarm-orbit'), undefined)
  h.find('member-core').onKey(); assert.match(h.find('swarm-note').label, /координатору/)
})

test('board and agent drafts stay with the correct chat and recipient, including late replies and stale actions', async t => {
  const h = await desktop(t)
  h.press('tab-board'); h.text = 'Общее'
  h.press('route-9'); assert.equal(h.text, ''); assert.equal(h.find('back').text, 'Доска')
  assert.equal(h.render().filter(p => p.text === h.board.people[3].brief).length, 1)
  h.text = 'Личное'; h.press('back'); assert.equal(h.text, 'Общее')
  const stop = h.find('swarm-stop'), send = h.find('send-note'), gate = Promise.withResolvers()
  h.reply = gate.promise; send.onPress(); h.reply = undefined
  await h.route('two'); assert.ok(h.find('swarm-orbit'))
  h.press('member-cache'); assert.equal(h.text, ''); h.text = 'Общее'
  stop.onPress(); send.onPress(); gate.resolve(h.board); await tick()
  assert.equal(h.text, 'Общее')
  await h.route('one'); assert.equal(h.text, '')
  h.press('route-9'); assert.equal(h.text, 'Личное')
  assert.deepEqual(h.calls, [{ server: 'local', sessionID: 'one', op: 'post', to: 'all', text: 'Общее' }])
})

test('wide panels keep the map alongside the feed and selected agent, with reduced motion respected', async t => {
  const h = await desktop(t)
  h.width = 870; h.view.reducedMotion = true
  assert.ok(h.find('swarm-orbit')); assert.equal(h.find('posts').count, 10)
  assert.equal(h.find('post-track'), undefined)
  h.press('member-cache')
  assert.ok(h.find('swarm-orbit')); assert.match(h.find('swarm-note').label, /@cache/)
  assert.equal(h.render().some(p => p.loop || p.enter), false)
  h.width = 320; assert.equal(h.find('swarm-orbit'), undefined)
  h.press('back'); assert.ok(h.find('post-track'))
})

test('failed and stopped workers keep their messages without accepting drops or follow-ups; a new turn resets the view', async t => {
  const board = fixture()
  board.people[3].state = 'error'
  board.posts.push({ kind: 'handoff', from: 'user', to: ['core'], deferred: ['cache'], text: 'Координатору' })
  const h = await desktop(t, board)
  for (const tab of ['map', 'map:links']) {
    h.press('tab-' + tab); assert.equal(h.find('drop-cache').disabled, true)
    h.press('member-cache'); assert.equal(h.find('swarm-note'), undefined)
    assert.ok(h.render().some(p => p.text === 'Координатору')); h.press('back')
  }
  h.press('swarm-stop'); await tick(); assert.equal(h.calls[0].op, 'stop')
  await h.update({ phase: 'stopped' })
  assert.equal(h.find('swarm-stop'), undefined); assert.equal(h.find('drop-list').disabled, true)
  h.press('member-list'); assert.equal(h.find('swarm-note'), undefined)
  await h.update({ ...empty(true), phase: 'planning' })
  assert.equal(h.find('tab-map:links'), undefined); assert.equal(h.find('post-track'), undefined)
  await h.update(empty(true)); h.press('swarm-compose'); assert.equal(h.focus, 'chat')
})

test('real Team snapshots: expansion preserves the post cursor, separates slots from concurrency and records the reason', async t => {
  const room = new Team('one', { directory: process.cwd(), notify() {},
    execute: (_, __, ___, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve('stopped'), { once: true })) })
  t.after(() => room.stop())
  const task = (name, ...after) => ({ name, focus: name, role: 'Агент', brief: 'Задача ' + name, after })
  room.reserveReview = true; room.parallel = 3; room.begin()
  room.add([task('a'), task('b'), task('c')], 'Первая группа')
  const h = await desktop(t, room.snapshot())
  h.width = 220; h.press('prev-post')
  assert.ok(h.find('post-1')); assert.match(h.texts(), /Занято 3 из 8 · Доступно 5/)
  room.add([task('d'), task('e'), task('f', 'b')], undefined, false, 'Две независимые проверки')
  await h.update(room.snapshot())
  assert.ok(h.find('post-1')); assert.match(h.texts(), /Занято 6 из 8 · Доступно 2/)
  assert.match(h.texts(), /Тестировщик: отложен/)
  assert.match(h.find('member-d').label, /В очереди/); assert.match(h.find('member-f').label, /Ждёт: @b/)
  assert.match(h.find('team-history').label, /Расширение \+3 · Две независимые проверки/)
  room.parallel = 6; await h.update(room.snapshot())
  assert.match(h.find('member-d').label, /В работе/); assert.match(h.texts(), /Лимит 6 · Пик 5/)
  h.find('team-history').onKey()
  assert.match(h.texts(), /Расширение: 3 → 6/); assert.match(h.texts(), /@d · d, @e · e, @f · f/)
  assert.match(h.texts(), /Две независимые проверки/); assert.match(h.texts(), /Свободно для запуска: 1/)
  h.press('back'); assert.ok(h.find('post-1')); assert.deepEqual(h.calls, [])
})

test('requesting another worker opens a coordinator draft, preserving existing notes and refusing stale actions', async t => {
  const h = await desktop(t, fixture(100_000))
  h.press('tab-board'); h.text = 'На доску'
  h.press('request-agent'); assert.equal(h.focus, 'note'); assert.match(h.text, /^Добавь агента/)
  assert.deepEqual(h.calls, []); h.text = 'Проверь доступность агента'
  h.press('back'); assert.equal(h.text, 'На доску')
  h.press('request-agent'); assert.equal(h.text, 'Проверь доступность агента')
  h.press('send-note'); await tick(); assert.equal(h.calls[0].to, 'core')
  h.press('back'); const add = h.find('request-agent')
  await h.update({ slots: { ...h.board.slots, available: 0, used: 8 } })
  assert.equal(h.find('request-agent'), undefined); add.onPress(); assert.equal(h.text, 'На доску')
  await h.update({ phase: 'done', slots: { ...h.board.slots, available: 1, used: 7 } })
  assert.equal(h.find('request-agent'), undefined)
})

test('the worker clock uses the latest run only, counts total tokens and never polls the server', async t => {
  const h = await desktop(t, fixture(100_000))
  h.press('member-cache'); assert.equal(h.timers.length, 0)
  assert.match(h.texts(), /Ожидание: 7 с/); assert.match(h.texts(), /Работа: 21 с/)
  assert.match(h.texts(), /Первый токен: 745 мс/); assert.match(h.texts(), /Токенов всего: 2411/)
  assert.equal(h.timers.length, 1); h.advance(1000)
  assert.match(h.texts(), /Работа: 22 с/); assert.equal(h.reads, 1)
  const people = structuredClone(h.board.people)
  Object.assign(people[3], { state: 'done', endedAt: 101_300, tokens: 3222 })
  await h.update({ people }); h.advance(7000)
  assert.match(h.texts(), /Работа: 22 с/); assert.match(h.texts(), /Токенов всего: 3222/); assert.equal(h.timers.length, 0)
  h.press('back'); h.press('member-speed')
  assert.match(h.texts(), /Ждёт: @list/); assert.match(h.texts(), /Ожидание: 36 с/)
  assert.doesNotMatch(h.texts(), /Работа:|Первый токен:/); assert.match(h.texts(), /Токенов всего: 0/)
  h.press('back'); h.advance(1000); h.render(); assert.equal(h.timers.length, 0)
})

test('reassignment keeps earlier briefs and distinguishes a new assignment from a follow-up', async t => {
  const board = fixture(100_000), worker = board.people[0], previous = worker.brief
  Object.assign(worker, { state: 'working', brief: 'Повторно измерь частоту кадров.', assignmentTurn: 2, turns: 2,
    queuedAt: 98000, startedAt: 99000, endedAt: undefined, firstTokenAt: undefined, activity: 'Читает файл' })
  board.posts.push({ kind: 'brief', from: 'core', to: [worker.name], text: worker.brief })
  board.assignments.push({ kind: 'reassign', names: [worker.name], at: 98000, reason: 'Проверить результат оптимизации' })
  const h = await desktop(t, board)
  assert.match(h.find('member-profile').label, /Новое задание · Читает файл/)
  h.press('member-profile')
  assert.match(h.texts(), /Запусков: 2/); assert.match(h.texts(), /Причина: Проверить результат оптимизации/)
  for (const text of [worker.brief, previous]) assert.equal(h.render().filter(p => p.text === text).length, 1)
  h.press('back'); h.press('tab-map:links')
  const people = structuredClone(board.people); people[0].turns++
  await h.update({ people }); assert.match(h.find('member-profile').label, /Повторный запуск · Читает файл/)
})

test('a recovering member shows the stop barrier, pending retry, reason and resumed work', async t => {
  const board = fixture(100_000), p = board.people[5]
  p.turns = 1
  p.recovery = { attempt: 1, limit: 2, reason: 'Тайм-аут.', stopping: true }
  const h = await desktop(t, board)
  assert.match(h.find('member-speed').label, /Автоповтор 1\/2 · Ждёт остановки/)
  h.press('member-speed')
  assert.match(h.texts(), /Причина автоповтора: Тайм-аут/)
  const people = structuredClone(board.people)
  people[5].recovery.stopping = false
  await h.update({ people }); assert.match(h.texts(), /Автоповтор 1\/2 · В очереди/)
  Object.assign(people[5], { state: 'working', turns: 2, activity: 'Читает файл' })
  await h.update({ people }); assert.match(h.texts(), /Автоповтор 1\/2 · Читает файл/)
})

test('nine-agent dependency graph fits narrow and wide panels even when the first worker depends on the last', async t => {
  const board = fixture()
  board.people.push(...['last', 'source'].map(name => ({ ...board.people[0], name, focus: name, state: 'working' })))
  Object.assign(board.people[0], { state: 'waiting', after: ['source'], turns: 1, assignmentTurn: 2 })
  const h = await desktop(t, board)
  h.press('tab-map:links')
  for (const width of [220, 279, 310, 340, 532, 716, 870, 1120]) {
    h.width = width
    const tree = h.render(), canvas = tree.find(p => p.key === 'swarm-links')
    const drops = tree.filter(p => p.key?.startsWith('drop-'))
    assert.equal(drops.length, 9)
    assert.ok(h.find('drop-profile').pin.top > h.find('drop-source').pin.top)
    assert.match(h.find('member-profile').label, /Новое задание · Ждёт: @source/)
    for (const [i, { w, h: height, pin: { top, left } }] of drops.entries()) {
      assert.ok(left >= 0 && top >= 0 && left + w <= canvas.w && top + height <= canvas.h)
      for (const b of drops.slice(0, i)) assert.ok(left + w <= b.pin.left || b.pin.left + b.w <= left ||
        top + height <= b.pin.top || b.pin.top + b.h <= top)
    }
  }
})

test('old snapshots keep their review verdicts and never fabricate missing capacity or counters', async t => {
  const h = await desktop(t, { ...fixture(), review: 'working', parallel: 3 })
  assert.equal(h.find('team-slots'), undefined); assert.equal(h.find('team-history'), undefined)
  assert.match(h.texts(), /Тестировщик: проверяет/); assert.doesNotMatch(h.texts(), /Пик|undefined|NaN/)
  h.press('member-cache'); assert.equal(h.find('worker-metrics'), undefined)
  h.press('back'); await h.update({ review: 'changes' }); assert.match(h.texts(), /Тестировщик: нужны правки/)
  await h.update({ review: 'approved', phase: 'done' }); assert.match(h.texts(), /Тестировщик: одобрил/)
})
