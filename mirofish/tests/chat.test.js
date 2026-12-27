import test from 'node:test'
import assert from 'node:assert/strict'
import { chatInput, connectChat, parseCommand } from '../chat.js'

const request = (text, id = 'message') => ({ id, type: 'user', text })
const model = { id: 'test', providerID: 'local' }

test('explicit commands accept MoreFish and MiroFish; mentions, quotes and questions about usage are inert', () => {
  for (const text of ['проверь в morefish', 'Проверь в MiroFish!', 'Проверь это в Мирофиш', 'проверь в морефиш']) {
    assert.deepEqual(parseCommand(text), { count: 25, idea: undefined })
  }
  for (const text of ['а я не могу просто написать проверь в morefish?', '«проверь в MiroFish»', 'не проверь в morefish',
    'проверь в morefish как работает плагин', 'проверь в morefishing', 'это пример:\nпроверь в morefish', 'проверь в morefish или обсудим позже']) {
    assert.equal(parseCommand(text), undefined)
  }
  assert.deepEqual(parseCommand('  Проверь в morefish на 100 человек: Первая строка\nВторая  '), { count: 100, idea: 'Первая строка\nВторая' })
})

test('the previous exchange includes only user text and the final visible response, explicit ideas override it', () => {
  const history = [request('другая тема', 'old'), request('Прокат инструментов', 'current'),
    { type: 'assistant', finish: 'tool-calls', content: [{ type: 'text', text: 'промежуточный ответ' }] },
    { type: 'assistant', finish: 'stop', content: [{ type: 'reasoning', text: 'мысли' }, { type: 'tool' }, { type: 'text', text: 'Для соседей' }] },
    { type: 'idle', outcome: 'succeeded' }, { type: 'synthetic', text: 'скрытое сообщение' }]
  const input = text => chatInput([...history, request(text)], 'message')
  assert.deepEqual(input('проверь в morefish'), { count: 25, idea: 'Прокат инструментов\n\nДля соседей' })
  assert.deepEqual(input('проверь в MiroFish 100: Коворкинг'), { count: 100, idea: 'Коворкинг' })
  for (const suffix of [' 26: идея', ' 0: идея', ' 1025: идея', ':', ': ' + 'a'.repeat(12001), ': token=secret']) {
    assert.ok(input('проверь в morefish' + suffix).error)
  }
  const cmd = request('проверь в morefish')
  assert.ok(chatInput([cmd], cmd.id).error)
  assert.ok(chatInput([...history, { type: 'compaction' }, cmd], cmd.id).error)
  assert.ok(chatInput([...history, { ...cmd, files: [{}] }], cmd.id).error)
  assert.ok(chatInput([...history, cmd], 'old').error)
})

test('hooks only process an admitted command in its own session once and return results to the chat', async () => {
  const hooks = {}, starts = [], prompt = request('проверь в morefish: Прокат')
  const session = { hook: (name, fn) => { hooks[name] = fn }, context: async () => [prompt] }
  await connectChat({ session }, async (...args) => { starts.push(args); return { done: 25 } })
  const admitted = { sessionID: 'a', messageID: prompt.id, prompt, metadata: { keep: true } }
  await hooks.prompt(admitted)
  assert.deepEqual(starts, [])
  assert.equal(admitted.metadata.keep, true)
  const context = sessionID => ({ sessionID, model, system: [], messages: [
    { role: 'user', metadata: admitted.metadata, content: [{ type: 'text', text: prompt.text }] },
  ] })
  await hooks.context(context('b'))
  assert.deepEqual(starts, [])
  const event = context('a')
  await Promise.all([hooks.context(event), hooks.context(context('a'))])
  assert.deepEqual(starts, [['a', { idea: 'Прокат', count: 25, model }]])
  assert.match(event.messages[0].content.at(-1).text, /"done":25/)
  assert.equal(prompt.text, 'проверь в morefish: Прокат')
})
