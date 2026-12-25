import test from 'node:test'
import assert from 'node:assert/strict'
import { collect, digits, elapsed, interrupt, select, short, total, withPilot } from '../gui/sessions.ts'

const directory = 'E:\\Проекты\\Web UI'
const info = (id, extra = {}) => ({ id, title: id, location: { directory }, time: { updated: 4000, busy: 1000 }, ...extra })
const ok = json => ({ ok: true, json })
const data = value => ok({ data: value })
const recent = '/api/session?archived=false&order=desc&limit=100'
const active = '/api/session/active'
const query = '?location%5Bdirectory%5D=' + encodeURIComponent(directory)
const permissions = '/api/permission/request' + query
const forms = '/api/form' + query
function mock(overrides = {}) {
  const handlers = {
    [recent]: data([]), [active]: data({}), '/api/debug/location': ok([{ directory }]),
    [permissions]: data([]), [forms]: data([]), ...overrides,
  }
  const calls = []
  return {
    calls, EncodeUri: encodeURIComponent,
    async RequestAsync(method, path, body, options) {
      calls.push([method, path, options.server])
      return handlers[path] ?? { ok: false, status: 404 }
    },
  }
}
const snapshot = (api, known = []) => collect(api, 'local', 'Desktop', known)

test('AutoPilot summaries match only the same server, run and coordinator', async () => {
  const { rows } = await snapshot(mock({ [recent]: data([info('a', { agent: 'autopilot', outcome: 'succeeded' })]) }))
  const run = { phase: 'failed', label: 'Не прошла проверка', started: 1000, sessionID: 'a', server: 'local', active: false }
  const applied = withPilot(rows, [run])
  assert.equal(select(applied, 'AutoPilot', 'error').visible[0].pilot, run)
  assert.equal(withPilot(rows, [{ ...run, phase: 'incomplete' }])[0].state, 'incomplete')
  for (const overrides of [{ active: true }, { server: 'remote' }, { started: 999 }]) {
    assert.equal(withPilot(rows, [{ ...run, ...overrides }])[0].pilot, undefined)
  }
  assert.equal(withPilot([{ ...rows[0], parent: 'local/b' }], [run])[0].pilot, undefined)
  assert.equal(rows[0].state, 'done')
})

test('background permissions and questions appear even without a running turn', async () => {
  const api = mock({
    [recent]: data([info('a'), info('b'), info('c', { outcome: 'failed' })]),
    [active]: data({ c: { type: 'running' } }),
    [permissions]: data([{ sessionID: 'a', message: 'private message' }]),
    [forms]: data([{ sessionID: 'a' }, { sessionID: 'b' }]),
  })
  const { rows, partial } = await snapshot(api)
  assert.equal(partial, false)
  assert.deepEqual(rows.map(p => p.state), ['permission', 'question', 'running'])
  assert.equal(rows[0].active, false)
  assert.equal(rows[0].project, 'Web UI')
  assert(!JSON.stringify(rows).includes('private message'))
  assert.equal(api.calls.length, 5)
  assert(api.calls.every(([method, , server]) => method === 'GET' && server === 'local'))
})

test('active workers and pending requests outside the recent page are fetched by ID', async () => {
  const api = mock({
    [recent]: data([info('parent'), info('old', { time: { archived: 100 } })]),
    [active]: data({ child: { type: 'running' } }), [forms]: data([{ sessionID: 'q' }]),
    '/api/session/child': data(info('child', { parentID: 'parent' })), '/api/session/q': data(info('q')),
  })
  const { rows, partial } = await snapshot(api)
  assert(!partial)
  assert.deepEqual(select(rows, '', 'all').visible.map(p => p.id), ['q', 'child', 'parent'])
  assert.equal(select(rows, '', 'agents').visible[0].parent, 'local/parent')
})

test('session queues cover a missing workspace index and deduplicate known requests', async () => {
  const api = mock({ [recent]: data([info('x')]), [active]: data({ x: {} }), '/api/debug/location': { ok: false },
    '/api/session/x/permission': data([]), '/api/session/x/form': data([{ sessionID: 'x' }]) })
  const { rows, partial } = await snapshot(api, [{ serverId: 'local', id: 'x', status: 'waiting-permission' }])
  assert(partial)
  assert.equal(rows[0].state, 'question')
  assert.equal(api.calls.filter(([, url]) => url === '/api/session/x/form').length, 1)
})

test('missing activity data is never interpreted as completed work or permission to stop', async () => {
  const api = mock({ [recent]: data([info('x', { outcome: 'succeeded' })]), [active]: { ok: false } })
  const { rows, partial } = await snapshot(api)
  assert(partial)
  assert.equal(rows[0].state, 'unknown')
  assert.equal(await interrupt(api, rows[0]), false)
  assert(!api.calls.some(([method]) => method === 'POST'))
})

test('an unavailable recent page still allows monitoring a live job', async () => {
  const api = mock({ [recent]: { ok: false }, [active]: data({ x: {} }), '/api/session/x': data(info('x')) })
  const { rows, partial } = await snapshot(api)
  assert(partial)
  assert.equal(rows[0].state, 'running')
})

test('running Swarm workers sit next to their coordinator; requests stay first', async () => {
  const api = mock({ [active]: data({ core: {}, worker: {}, other: {}, wait: {} }), [forms]: data([{ sessionID: 'wait' }]),
    [recent]: data([info('core', { title: 'Рефакторинг' }), info('other', { time: { busy: 2000 } }),
      info('worker', { time: { busy: 3000 }, metadata: { swarmOwner: 'core' } }), info('wait')]) })
  const { rows } = await snapshot(api)
  assert.deepEqual(select(rows, '', 'all').visible.map(p => p.id), ['wait', 'core', 'worker', 'other'])
  const selected = select(rows, '  РЕФАКТ  ', 'agents')
  assert.equal(selected.filters.all.length, 2)
  assert.equal(selected.visible.length, 1)
  assert(selected.visible[0].swarm)
  assert.equal(selected.visible[0].parent, 'local/core')
})

test('an inherited swarmOwner does not turn a linked subagent into the coordinator’s worker', async () => {
  const { rows } = await snapshot(mock({ [recent]: data([info('sub', { parentID: 'parent', metadata: { swarmOwner: 'root' } })]) }))
  assert.equal(rows[0].parent, 'local/parent')
  assert.equal(rows[0].swarm, false)
})

test('the same session ID on another server cannot override local state', async () => {
  const api = mock({ [recent]: data([info('err', { outcome: 'failed' }), info('stop', { outcome: 'interrupted' }), info('ok', { outcome: 'succeeded' })]) })
  const { rows } = await snapshot(api, [{ id: 'err', serverId: 'local', lastErrorStatus: 429 }, { id: 'err', serverId: 'other', lastErrorStatus: 500 }])
  assert.deepEqual(rows.map(p => p.state), ['error', 'stopped', 'done'])
  assert.equal(select(rows, 'web ui', 'error').visible[0].errorCode, 429)
})

test('usage sums input, output, reasoning and both cache counters exactly once', () => {
  assert.equal(total({ input: 12, output: 4 }), 16)
  assert.equal(total({ input: 12, cache: { read: 3 } }), 15)
  assert.equal(digits(undefined), '—')
  assert.equal(digits(0), '0')
  assert.equal(total({ input: 1210, output: 42, reasoning: 80, cache: { read: 4000, write: 13 } }), 5345)
  assert.equal(short(5345), '5\u202f345')
  assert.equal(short(10999), '11 тыс.')
  assert.equal(short(999990), '1 млн')
  assert.equal(short(2580860), '2,6 млн')
})

test('timer freezes on completion and rejects malformed time ranges', () => {
  const row = { active: true, started: 1000, ended: 5000, state: 'running' }
  assert.equal(elapsed(row, 3662000), '1:01:01')
  assert.equal(elapsed({ ...row, active: false, state: 'done' }, 90000), '00:04')
  assert.equal(elapsed(row, 500), '—')
  assert.equal(elapsed({ active: false, state: 'question' }, 90000), '—')
})

const target = { server: 'remote', id: 'id/1', directory, active: true, started: 1000 }
const path = '/api/session/id%2F1', stop = path + '/interrupt?resume=false'
test('confirmed interruption only affects the selected server and session, without auto-resume', async () => {
  const api = mock({ [path]: data(info(target.id)), [stop]: ok({ interrupted: true }) })
  assert(await interrupt(api, target))
  assert.deepEqual(api.calls, [['GET', path, 'remote'], ['POST', stop, 'remote']])
})

test('a finished or superseded turn cannot be stopped from an old selection', async () => {
  for (const time of [{ busy: 1100 }, { busy: 1000, idle: 1200 }, {}]) {
    const api = mock({ [path]: data(info(target.id, { time })) })
    assert.equal(await interrupt(api, target), false)
    assert.equal(api.calls.length, 1)
  }
})

test('reject a different project or incorrect session returned by the server', async () => {
  for (const session of [info('another'), info(target.id, { location: { directory: '/other' } })]) {
    const api = mock({ [path]: data(session) })
    await assert.rejects(interrupt(api, target))
    assert.equal(api.calls.length, 1)
  }
})

test('an idle reply or a server error never reports a successful stop', async () => {
  const api = result => mock({ [path]: data(info(target.id)), [stop]: result })
  assert.equal(await interrupt(api(ok({ interrupted: false })), target), false)
  await assert.rejects(interrupt(api(ok({})), target))
  await assert.rejects(interrupt(api({ ok: false, status: 403 }), target))
})
