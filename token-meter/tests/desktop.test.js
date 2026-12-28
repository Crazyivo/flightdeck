import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const desktop = process.platform === 'win32' && process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs/ai.opencode.desktop/opencode-desktop.exe')
const scene = `
  import plugin from "@opencode/plugin"
  import { setup } from "./window"
  export default plugin.defineWindow(ctx => {
    const real = ctx.GetService("Sessions")
    const session = () => ({...real.Routed(), serverId:"local", agent:"autopilot", providerId:"fixture", modelId:"model-a"})
    const sessions = {Routed:session, Get:session, RoutedChanged:real.RoutedChanged}
    const tokens = {input:182150,output:17030,reasoning:1004,cache:{read:1914400,write:500}}
    const model = {id:"model-a",providerID:"fixture",variant:"high"}
    const steps = [88,68,101,74,85,92,59,96,56,69,90,45].map((output,i) => ({
      id:"m"+i, type:"assistant", model, tokens:{...tokens,output,reasoning:0,input:10000,cache:{read:59121,write:0}},
      time:{created:160000-i*10000, firstToken:161200-i*10000, streamed:162200-i*10000, completed:163000-i*10000}
    }))
    function resource(path) {
      const id = session().id
      const main = {id, model, tokens, location:{directory:"E:/Design studio"}, agent:"autopilot", projectID:"proj", title:"Страница проекта", time:{busy:100000,idle:163000}}
      const list = [main,{...main,id:"worker",title:"Swarm · Ревью · Итоговые изменения",metadata:{swarmOwner:id}}]
      const stats = {tokens:{input:910750,output:85150,reasoning:5020,cache:{read:9572000,write:2500}}, steps:240, prompts:32, sessions:2, models:["high","max","medium","low","xhigh"].map((variant,i) => ({ model:{...model,variant}, steps:50-i, tokens, cost:1.4+i })), activity:[]}
      const data = path.includes("/stats") ? stats : path.includes("type=user") ? [{time:{created:100000}}] : path.includes("type=idle") ? [{time:{created:163000}}] : path.includes("/message") ? steps : path.includes("/session?") ? list : main
      return {json:{data},status:"ready",generation:1,ok:true}
    }
    const api = { Connected:ctx.CreateSignal(), OnEvent:()=>ctx.CreateSignal(), IsLocal:()=>true, IsLive:()=>true, EncodeUri:x=>x,
      Resource:resource, RequestAsync:async (method,path)=>resource(path),
      async RpcAsync(id,op) {
        const output = op === "prices" ? {rows:[{model,rate:{input:2,output:10,read:.2,write:2,source:"openai",
          tiers:[{over:272000,input:4,output:15,read:.4,write:4}]}}]} :
          op === "schedule" ? {queued:true} : op === "updates" ? {current:"0.12.0",version:"0.12.1",supported:true,available:true,safe:true,
            rows:["accelerator","autopilot","swarm","mission-control","token-meter","cortex","injector","vector","mirofish"].map((id,i)=>({id,managed:i!==8,version:"1.0.0",latest:"1.0.1",outdated:i===4||i===8}))} :
          {rows:[{model,calls:4,input:25861,output:9000}]}
        return {ok:true,json:{output}}
      }
    }
    // The scene host can expose privileged services that installed plugins cannot access.
    setup({GetService(name) {
      if (name === "Windows") throw Error("Token Meter must render without the windows capability")
      return name === "Sessions" ? sessions : name === "Server" ? api : ctx.GetService(name)
    },CreateEditor:()=>ctx.CreateEditor(),
      CreateSignal:()=>ctx.CreateSignal(),AddPopover:p=>ctx.AddPopover(p),AddSlot:s=>ctx.AddSlot(s)})
  })`

test('Desktop: opening statistics, period and price controls, narrow layout and updates', {
  skip: !desktop || !existsSync(desktop) ? 'Desktop unavailable' : false, timeout: 300000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'meter-ui-')), plugin = join(dir, 'plugin')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  await mkdir(plugin)
  for (const file of ['plugin.toml', 'metrics.ts', 'panels.ts', 'preferences.ts', 'init.ts']) {
    await copyFile(new URL('../' + file, import.meta.url), join(plugin, file === 'init.ts' ? 'window.ts' : file))
  }
  await writeFile(join(plugin, 'init.ts'), scene)
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir,
    HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: dir, RUNE_DIRS_ROOT: dir }
  const views = [['overview', 'dark'], ['history', 'light', '380x700', 'currency'], ['models', 'dark', '1340x790', 'price-0'],
    ['agents','light'], ['projects','dark','1340x790','time'], ['settings','light','380x700','field-cost'], ['prices','light','1340x790','save'],
    ['prices','dark','380x700'],
    ['updates','dark','1340x790','install'], ['updates','light','1340x790','auto','queued'], ['projects','light','1340x790','time','measured']]
  for (const [name, theme, size = '1340x860', key, state] of views) {
    const events = [{ t:.6, type:'tap', key:'token-meter-summary' }]
    if (name !== 'overview') events.push({ t:1.1, type:'tap', key:'meter-' + name })
    if (state || key && ['prices', 'history', 'settings'].includes(name)) events.push({ t:1.6, type:'tap', key:'meter-' + key })
    await writeFile(join(dir, 'click.json'), JSON.stringify({events}))
    const { stderr } = await promisify(execFile)(desktop, ['--scene', 'session', '--plugin-dir', plugin, '--size', size,
      '--theme', theme, '--scale', '1', '--frames', '145', '--snap', 'meter.png', '--tree', 'tree.json', '--script', 'click.json'],
    { cwd:dir, env, windowsHide:true, timeout:35000 })
    if (process.env.METER_TEST_SHOTS) await copyFile(join(dir,'meter.png'), join(process.env.METER_TEST_SHOTS, 'meter-' + (state ?? name) + '.png'))
    const { elements } = JSON.parse(await readFile(join(dir, 'tree.json'), 'utf8'))
    const keys = elements.map(e=>e.key).filter(k=>k?.includes('meter'))
    if (name === 'prices' && !key) {
      assert.match(JSON.stringify(elements), /Models\.dev/)
      assert.ok(keys.includes('meter-rate-3'))
    }
    for (const id of ['body-' + name, state === 'measured' ? null : key].filter(Boolean)) assert.ok(keys.includes('meter-' + id), JSON.stringify({id,keys,stderr:stderr.slice(-1200)}))
    if (state === 'queued') assert.ok(!keys.includes('meter-install'), 'install action remained after enabling automatic updates')
    if (state === 'measured') assert.ok(!keys.includes('meter-time'), 'project time did not load')
  }
})
