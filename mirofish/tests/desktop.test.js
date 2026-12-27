import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const desktop = process.platform === 'win32' && process.env.LOCALAPPDATA &&
  path.join(process.env.LOCALAPPDATA, 'Programs/ai.opencode.desktop/opencode-desktop.exe')

test('Desktop: message menu opens a preview; a button or a chat event opens the feed', {
  skip: !desktop || !existsSync(desktop) ? 'Desktop is unavailable' : false,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mirofish-ui-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const dir = path.join(root, 'plugin')
  await mkdir(dir)
  await copyFile(new URL('../gui/plugin.toml', import.meta.url), path.join(dir, 'plugin.toml'))
  await copyFile(new URL('../gui/panel.ts', import.meta.url), path.join(dir, 'panel.ts'))
  await copyFile(new URL('../gui/init.ts', import.meta.url), path.join(dir, 'window.ts'))
  const scene = chat => `
    import plugin from "@opencode/plugin"
    import { setup } from "./window"
    export default plugin.defineWindow(ctx => {
      const sessions = ctx.GetService("Sessions")
      const idea = "Хочу открыть библиотеку инструментов для жителей дома. Будут ли соседи брать дрель напрокат?"
      let menu, review
      const opened = ctx.CreateSignal()
      const api = {
        Connected: ctx.CreateSignal(), OnEvent: name => name === "rpc.mirofish.open" ? opened : ctx.CreateSignal(),
        async RpcAsync(id, method, input) {
          if (method === "start" || ${chat}) {
            if (${chat} ? method !== "state" : review || input.count !== 25 || input.idea !== idea || input.model.id !== "test") throw Error("Invalid submission")
            review = { idea, id: "1", model: "test", count: 25, calls: 1, done: 25, stage: "done", engine: "MiroFish / OASIS",
              totals: { yes: 12, maybe: 8, no: 5 }, page: 0, pages: 3, filter: "all", rows: [
                {id: 1, name: "Елена", bio: "Снимаю квартиру, часто переезжаю", stance: "yes", content: "На две полки в год мне дрель не нужна, а взять её в том же доме было бы удобно.", check: "Можно ли забрать инструмент вечером после работы?", reply: 0, replies: 1},
                {id: 16, name: "Тимур", bio: "Работаю в мастерской", stance: "maybe", content: "А если дрель сломается на первой минуте?", check: "Согласовать условия ремонта заранее.", reply: 1, parent: "Елена"},
              ] }
          }
          return { ok: true, json: { output: { sessionID: input.sessionID, review: review ?? null, message: "" } } }
        },
      }
      const composer = { Model: () => ({ modelId: "test", providerId: "mock" }), PickerChanged: ctx.CreateSignal() }
      setup({ GetService: name => name === "Server" ? api : name === "Composer" ? composer : ctx.GetService(name),
        CreateSignal: () => ctx.CreateSignal(), CreateEditor: () => ctx.CreateEditor(), AddCommand: x => ctx.AddCommand(x),
        AddMenuItem: x => { if (x.menu === "session.message") menu = x; return ctx.AddMenuItem(x) }, AddPanel: x => ctx.AddPanel(x) })
      task.delay(.5, () => {
        const t = sessions.Routed()
        if (${chat}) opened.Fire({serverId: t.serverId, data: { data: {sessionID: t.id} }})
        else menu.run("abc", { text: idea, sessionId: t.id })
      })
    })`
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: root, TMP: root,
    USERPROFILE: root, HOME: root, APPDATA: root, LOCALAPPDATA: root, RUNE_DIRS_ROOT: root, XDG_CONFIG_HOME: root }
  for (const name of ['form', 'feed', 'chat']) {
    const start = name !== 'form'
    await writeFile(path.join(dir, 'init.ts'), scene(name === 'chat'))
    const events = name === 'feed' ? [{ t: 1.6, type: 'tap', key: 'mf-start' }] : []
    await writeFile(path.join(root, 'input.json'), JSON.stringify({ events }))
    const { stderr } = await promisify(execFile)(desktop, ['--scene', 'session', '--plugin-dir', dir, '--size', '1340x880',
      '--theme', start ? 'light' : 'dark', '--scale', '1', '--frames', '185', '--snap', 'view.png', '--tree', 'tree.json', '--script', 'input.json'],
    { cwd: root, env, timeout: 45000, windowsHide: true })
    const { elements } = JSON.parse(await readFile(path.join(root, 'tree.json'), 'utf8'))
    const shots = path.join(tmpdir(), 'opencode')
    if (existsSync(shots)) await copyFile(path.join(root, 'view.png'), path.join(shots, `mirofish-${name}.png`))
    const keys = elements.filter(e => /mf-|toast-description/.test(e.key)).map(e => e.key)
    assert.ok(keys.includes(start ? 'mf-copy-1' : 'mf-start'), JSON.stringify([keys, stderr.slice(-1300)]))
    if (start) assert.ok(keys.includes('mf-maybe'))
  }
})
