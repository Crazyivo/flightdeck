import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

// Replay real toolbar taps in the offline Desktop sample scene. Only the host
// knows when SetText becomes visible and when the cached toolbar is redrawn.
const desktop = process.platform === 'win32' && process.env.LOCALAPPDATA &&
  path.join(process.env.LOCALAPPDATA, 'Programs/ai.opencode.desktop/opencode-desktop.exe')

test('Desktop: the native composer commits a rewrite and a second tap restores the original', {
  skip: !desktop || !existsSync(desktop) ? 'OpenCode Desktop for Windows is unavailable' : false,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'flightdeck-injector-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const dir = path.join(root, 'fixture')
  await mkdir(dir)
  await copyFile(new URL('../gui/init.ts', import.meta.url), path.join(dir, 'window.ts'))
  await copyFile(new URL('../gui/prompt.ts', import.meta.url), path.join(dir, 'prompt.ts'))
  await writeFile(path.join(dir, 'plugin.toml'), 'id = "injector"\nname = "Injector"\nversion = "0.1.0"\ncontract = "1.22"\nentry = "init.ts"\n')
  await writeFile(path.join(dir, 'init.ts'), `
    import plugin from "@opencode/plugin"
    import { setup } from "./window"
    export default plugin.defineWindow(ctx => {
      const c = ctx.GetService("Composer")
      task.delay(.3, () => c.AttachNote({ title: "Заметка", text: "PRIVATE_NOTE" }))
      const host = {
        Server: { IsLive: () => true, async RpcAsync(id, method, input) {
          if (JSON.stringify(input).includes("PRIVATE_NOTE")) throw Error("Unexpected attachment")
          await task.wait()
          return { ok: true, json: { output: { text: JSON.stringify({ prompt: "Исправь кнопку на телефоне." }) } } }
        } },
        Composer: {
          Active: () => true, Model: () => ({ providerId: "local", modelId: "fixture" }), Agent: () => "build",
          Text: () => c.Text(), SetText: text => c.SetText(text), Composing: () => c.Composing(), Focus: () => c.Focus(),
          SetSelection: (a,b) => c.SetSelection(a,b), RevealCaret: () => c.RevealCaret(), TextChanged: c.TextChanged,
          Submitted: c.Submitted, PickerChanged: c.PickerChanged,
        },
        Tabs: { List: () => [{ id: "test", active: true, sessionId: "chat", server: "local" }], Changed: ctx.CreateSignal() },
        Sessions: { Routed: () => ({ id: "chat", serverId: "local", directory: "fixture" }), RoutedChanged: ctx.CreateSignal() },
      }
      setup({ GetService: name => host[name] ?? ctx.GetService(name), AddSlot: s => ctx.AddSlot(s), AddCommand: s => ctx.AddCommand(s) })
    })`)
  const text = 'почини кнопку на мобилке'
  const events = [
    { t: .5, type: 'tap', key: 'prompt' }, { t: .8, type: 'type', text },
    { t: 1.6, type: 'tap', key: 'injector-upgrade' },
  ]
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: root, TMP: root,
    USERPROFILE: root, HOME: root, APPDATA: root, LOCALAPPDATA: root, RUNE_DIRS_ROOT: root, XDG_CONFIG_HOME: root }
  // Capture final committed frames. Timed intermediate trees may be sampled
  // before a frame's pending native edits reach the prompt field.
  for (const undo of [false, true]) {
    if (undo) events.push({ t: 2.8, type: 'tap', key: 'injector-undo' })
    await writeFile(path.join(root, 'input.json'), JSON.stringify({ events }))
    const { stderr } = await promisify(execFile)(desktop, ['--scene', 'session', '--plugin-dir', dir, '--size', '1100x720',
      '--theme', undo ? 'light' : 'dark', '--scale', '1', '--frames', '220', '--snap', 'view.png', '--tree', 'tree.json', '--script', 'input.json'],
      { cwd: root, env, timeout: 30000, windowsHide: true })
    const { elements } = JSON.parse(await readFile(path.join(root, 'tree.json'), 'utf8'))
    const find = key => elements.find(e => e.key === key)
    const button = find(undo ? 'injector-upgrade' : 'injector-undo')
    assert.ok(button, JSON.stringify([elements.filter(e => /injector-|toast-description/.test(e.key)).map(e => e.text ?? e.key), stderr.slice(-1000)]))
    assert.equal(find('prompt').text, undo ? text : 'Исправь кнопку на телефоне.')
    assert.ok(elements.some(e => e.text === 'PRIVATE_NOTE'), 'the note must remain attached')
    const [x, y, w, h] = button.rect
    assert.deepEqual([w, h], [28, 28])
    const [end, top] = find('composer-toolbar-trailing').rect
    assert.ok(x + w <= end && end - x - w < 12 && y === top)
  }
})
