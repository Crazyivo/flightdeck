import type { State } from "./view"

export const tips = {
  quiet: ["Тихий режим", "Чтобы снизить нагрузку, запускай проверки и задания Swarm по очереди. Режим сохранится в этом чате."],
  fast: ["Fast", "Для правки текста хватит одной основной проверки. Обязательные проверки сохранятся. Режим действует только в этом чате."],
  balanced: ["Balanced", "После правок пригодятся тесты, проверка типов и сборка, если они есть в проекте."],
  parallel: ["Balanced", "В Fast исполнители Swarm работают по очереди. В Balanced могут работать до трёх одновременно."],
  maximum: ["Maximum", "Для важных изменений включи все доступные проверки. С активным Swarm добавится ревью за дополнительные токены."],
  swarm: ["Swarm", "Включи Swarm под полем ввода, чтобы разделить независимые части задачи. Каждый агент расходует токены."],
  swarmOff: ["Swarm выключен", "Включи Swarm под полем ввода до отправки. Текст запроса сам по себе не запускает команду. Агенты расходуют токены."],
  autopilot: ["AutoPilot", "Выбери AutoPilot в меню Build для работы по плану с проверкой и исправлениями. Перед отправкой проверь бюджет."],
  meter: ["Token Meter", "Посмотри расход токенов, время ответа и статистику моделей в этом чате."],
  mission: ["Mission Control", "В одном окне видны активные чаты, исполнители и задачи, которые ждут ответа."],
  folder: ["Папка проекта", "В корне не нашлось команд проверки. Если код в подпапке, открой её как проект."],
  paths: ["Подсказки путей", "Включи подсказки в разделе «Память», чтобы модель получила подходящие пути из индекса проекта."],
  index: ["Индекс кода", "Включи индекс в разделе «Память», чтобы искать функции по имени в уже открытых файлах."],
} as const
export type Tip = keyof typeof tips
type Intent = Exclude<Tip, "parallel" | "folder">
const maxDraft = 4000

// Only the active composer's plain text is classified. Never keep a copy of a
// draft, parse attachments or send text (even excerpts) to an RPC or a model.
export function intent(draft: string): Intent | undefined {
  if (draft.length > maxDraft) return
  const text = draft.trim().toLowerCase().replace(/\s+/g, " ")
  if (!text || /^[!/<>]/.test(text) || /```|~~~/.test(text)) return
  // Respect explicit choices and opt-outs, including requests about usage.
  if (/без (советов|плагинов|ускорителя)|не (предлагай|советуй|меняй режим|включай|переключай|показывай)|\b(no suggestions|no plugins|do not|don['’]t|never)\b/.test(text)) return
  if (/\bswarm\b|сварм/.test(text)) {
    // A direct request warrants a switch reminder, even in Fast or quiet mode.
    // A mention, a question or a refusal must not suggest enabling the team.
    if (/\?|(^|\s)(не|без) |\b(no|without|avoid|skip)\b|^(как |что |если |объясни|расскажи|how |what |if |explain )/.test(text)) return
    if (/(^|\s)(используй|задействуй|включи|подключи|запусти|давай через|сделай через|хочу,? что ?бы ты использовал|use|enable|start) (плагин |the )?(swarm\b|сварм(?![а-яё]))/.test(text)) return "swarmOff"
    return
  }
  if (/\b(accelerator|autopilot|maximum|balanced|fast|token meter|mission control)\b/.test(text)) return
  if (/^(сколько |покажи |како[йе] |какие |расход |статистик|how many |what |show |list |token usage|active )/.test(text)) {
    if (/сколько .*токен|расход токен|статистик[ау] (моделей|токен)|token usage|how many tokens/.test(text)) return "meter"
    if (/активны[ех] (чат|сесси)|какие (чаты|агенты|задачи) (работают|активны|запущены)|active (chats|sessions)/.test(text)) return "mission"
  }
  if (/^(как |что |почему |зачем |если |расскажи|объясни|покажи пример|how |what |why |if |explain )/.test(text)) return
  if (/у меня (сейчас )?катка|я (сейчас )?(в катке|играю)|играю в доту|во время (игры|катки|матча)|не нагружай (пк|компьютер|процессор)|снизь нагрузку на (пк|компьютер)|while (i(['’]m| am) )?(gaming|playing)/.test(text)) return "quiet"
  if (/без (запуска|провер|сборк|тест|субагент|агент|команды|делегирования|параллелизма|автопилот)|(^|\s)не (запускай|выполняй|проверяй|делегируй|используй|распараллеливай|параллельно|надо|нужно|хочу|делай|исправляй|создавай|пиши|собирай|задействуй)|по очереди|последовательно|сам один|в одиночку|экономь токены/.test(text)) return
  if (/\b(no|skip|without) (running |using )?(tests?|checks?|agents?|subagents?|delegation|plugins?|index|suggestions)\b|sequentially|one at a time|work alone/.test(text)) return

  const create = /(^|\s)(сделай|реализуй|разработай|напиши|создай|собери|сверстай|build|implement|create|make) /.exec(text)
  const fix = /исправь|поправь|почини|устрани|\bfix\b/.test(text)
  const change = create || fix || /замени|поменяй|измени|доделай|добавь|переделай|перепиши|обнови|подготовь|проведи|\b(change|replace|add|rewrite|update|prepare)\b/.test(text)
  const verify = /тест|провер|сборк|линтер|\b(tests?|checks?|lint|type-?check|verify|run build|tsc|pytest)\b/.test(text)
  if (/перед (релизом|публикацией|деплоем)|все проверки|полную проверку|before release|all checks/.test(text) ||
      change && /миграци|авторизаци|аутентификаци|платеж|платёж|оплат[уы]|рефакторинг|релиз|\b(migration|authentication|payments?|release|refactor)\b/.test(text)) return "maximum"
  const defects = /ошиб(к|ок)|баг(и|а|ов)?(?![а-яё])|сбо[йяеи]|\b(bugs?|errors?|failures?)\b/.test(text)
  const inspect = /(^|\s)(проверь|протестируй|check|test) /.test(text)
  if (fix && defects && (inspect || /найди|\bfind\b/.test(text))) return "autopilot"
  if (change && /полный аудит|аудит (всего )?(проекта|кода|сайта)|full (project |code )?audit/.test(text) ||
      inspect && !fix && /проект|приложени|сайт|репозитори|\b(project|app|site|repository)\b/.test(text) && (defects || /целиком|весь |всё |entire /.test(text))) return "maximum"
  const both = /фронт|клиентск|front[ -]?end/.test(text) && /б[эе]к|серверн|back[ -]?end/.test(text) && !/свяжи|интегрируй|сначала|затем|после этого|connect |integrate |then /.test(text)
  if (/(^|\s)(задействуй|подключи|запусти|используй) (несколько |других )?(суб)?агентов(?![а-яё])|\b(use|start) (multiple )?(sub)?agents\b/.test(text)) return "swarm"
  if ((change || /разбей|раздели|распараллель|split /.test(text)) && (both || /независимы[ех] (задач|част|модул|компонент|страниц)|параллельно .* и |independent (tasks|modules|pages)|in parallel/.test(text))) return "swarm"
  // Match the thing being built, not incidental mentions like “сделай кнопку на сайте”.
  if (create) {
    const subject = text.slice(create.index + create[0].length)
    if (/^(мне |нам )?([а-яё-]+(ый|ое|ий|ее) ){0,3}(сайт|лендинг|интернет-магазин|приложение)(?=$|[.,!:;]| (с |для |на |по |из |под ))/.test(subject) ||
        /^(me )?(an? )?(new )?(web ?site|landing page|web app|app|application)(?=$|[.,!:;]| (from |for |in |with |using ))/.test(subject) ||
        /^(мне |нам )?(проект|бота|сервис|игру) с нуля/.test(subject)) return "autopilot"
  }
  if (change && (/под ключ|до (готовности|конца|результата)|самостоятельно|автономно|end[ -]to[ -]end|until .*pass/.test(text) ||
      verify && /найди (причину|ошибку)|исправь (ошибк|сбо|баг|падающ)|почини|устрани|debug|fix .*fail/.test(text))) return "autopilot"
  if (!change) {
    if (!/найди|отыщи|\b(find|locate)\b/.test(text) || /без (индекса|подсказок)|не читай/.test(text)) return
    if (/реализаци|функци|определени|\b(function|definition)\b/.test(text)) return "index"
    if (/файл|компонент|\b(file|component)\b/.test(text)) return "paths"
    return
  }
  if (!verify && text.length < 120 && !/ и | and |[,;]|[.!?] |затем|потом|логик|код|весь|все |во вс|across|\b(all|then)\b/.test(text) &&
      /опечатк|текст (на кнопке|кнопки|заголовка)|подпись (кнопки|поля)|\btypo\b|button label/.test(text)) return "fast"
  if (verify || /компонент|страниц|форму|функци|модул|\b(api|page|component|module|function)\b/.test(text)) return "balanced"
}

export type Target = { server: string; directory: string; sessionID: string; draftTab?: string }
export const same = (a?: Target, b?: Target) => a?.server === b?.server && a?.directory === b?.directory && a?.sessionID === b?.sessionID && a?.draftTab === b?.draftTab

async function status<T extends { sessionID: string }>(server: ServerService, t: Target, plugin: string) {
  const res = await server.RpcAsync<T & { output?: T }>(plugin, "state", { sessionID: t.sessionID },
    { server: t.server, directory: t.directory, timeout: 4 })
  const data = res.json?.output ?? res.json
  return res.ok && data?.sessionID === t.sessionID ? data : undefined
}

export async function recommend(want: Intent | undefined, agent: string, server: ServerService, t: Target): Promise<Tip | undefined> {
  if (!want) return
  if (want === "meter") return t.sessionID ? want : undefined
  if (want === "mission") return want
  if (want === "swarmOff") {
    const team = await status<{ sessionID: string; enabled: boolean }>(server, t, "swarm")
    return team?.enabled === false ? want : undefined
  }
  if (want === "autopilot") {
    if (agent !== "build") return
    const pilot = await status<{ sessionID: string; preset: string }>(server, t, "autopilot")
    return pilot?.preset ? want : undefined
  }
  const state = await status<State>(server, t, "accelerator")
  if (!state || state.run?.active || !["fast", "balanced", "maximum"].includes(state.mode)) return
  if (want === "quiet") return state.quiet === false ? want : undefined
  if (want === "paths" || want === "index") {
    if (state.run && !state.indexing) return
    if (state.suggestions === false) return "paths"
    if (want === "index" && state.suggestions && state.optimize === false) return "index"
    return
  }
  if (want === "swarm") {
    if (state.quiet) return
    const team = await status<{ sessionID: string; enabled: boolean }>(server, t, "swarm")
    if (typeof team?.enabled !== "boolean") return
    if (state.mode === "fast") return "parallel"
    return team.enabled ? undefined : want
  }
  if (state.indexing && !state.commands.length && (state.run?.manual || want === "fast")) return "folder"
  if (want === "fast") return state.mode === "balanced" && (!state.indexing || state.commands.length > 1) && agent === "build" ? want : undefined
  if (want === "balanced") return state.mode === "fast" && (!state.indexing || state.commands.length > 1) ? want : undefined
  return state.mode !== "maximum" ? want : undefined
}

// Re-evaluate only after a pause. A change of wording with the same intent
// reuses the last result. A new tab, submission or setting invalidates it.
export function watchAdvisor(ctx: WindowContext, target: () => Target | undefined) {
  const composer = ctx.GetService("Composer"), sessions = ctx.GetService("Sessions"), tabs = ctx.GetService("Tabs")
  const server = ctx.GetService("Server"), enabled = ctx.GetService("Store").Value("task-advice", true)
  const changed = ctx.CreateSignal()
  let timer: TaskHandle | undefined, revision = 0, dismissed = false, busy = false, connected = true
  let last: Intent | undefined, tip: Tip | undefined, owner: Target | undefined, tab = "", agent = ""
  function show(next?: Tip) {
    if (tip === next) return
    tip = next; changed.Fire()
  }
  function clear() {
    timer?.cancel(); timer = undefined; revision++; last = undefined; show()
  }
  function activeTab() { return tabs.List().find(t => t.active)?.id ?? "" }
  function selected() { return (composer.Agent() || sessions.Routed()?.agent || "").toLowerCase() }
  function pauseReason() {
    if (!enabled.Get()) return "Советы отключены во всех окнах."
    if (!connected || !server.IsLive() || !composer.Active()) return "Открой чат с подключением к серверу OpenCode."
    if (sessions.Routed()?.busy || (composer.Delivery() ?? "send") !== "send") return "Пока идёт ответ, советы скрыты. После ответа можно набрать следующую задачу."
    if (!["build", "autopilot"].includes(selected())) return "Советы доступны в Build и AutoPilot."
  }
  function eligible() { return !pauseReason() }
  function update(force = false, length?: number) {
    if (!enabled.Get()) { clear(); return }
    const t = target(), nextTab = activeTab(), nextAgent = t ? selected() : ""
    if (!same(t, owner) || nextTab !== tab) {
      owner = t; tab = nextTab; dismissed = false; force = true
    }
    if (force || nextAgent !== agent) { agent = nextAgent; clear() }
    busy = !!sessions.Routed()?.busy
    if (length === 0) dismissed = false
    if (!t || !eligible()) { clear(); return }
    const size = length ?? composer.Text().length
    if (!size) { dismissed = false; clear(); return }
    if (size > maxDraft) { clear(); return }
    if (dismissed) return
    timer?.cancel()
    timer = task.delay(.4, async () => {
      timer = undefined
      if (!eligible() || !same(t, target()) || nextTab !== activeTab() || nextAgent !== selected()) return
      const want = intent(composer.Text())
      if (want === last) return
      last = want; show()
      const id = ++revision
      if (!want) return
      try {
        const result = await recommend(want, nextAgent, server, t)
        if (id !== revision || !same(t, target()) || nextTab !== activeTab() || !eligible() || selected() !== nextAgent) return
        if (want === intent(composer.Text())) show(result)
        else last = undefined
      } catch { if (id === revision) last = undefined }
    })
  }
  const refresh = () => update(true)
  enabled.Changed.Connect(refresh)
  composer.TextChanged.Connect(text => update(false, text.length))
  composer.Submitted.Connect(() => { dismissed = false; clear() })
  composer.PickerChanged.Connect(() => task.defer(update))
  composer.FocusChanged.Connect(focused => { if (focused && !tip && !timer) task.defer(refresh) })
  sessions.RoutedChanged.Connect(() => task.defer(update))
  sessions.Changed.Connect(s => {
    if (s.serverId !== owner?.server || s.id !== owner.sessionID || s.busy === busy) return
    // The composer can still be in queue/steer delivery during the idle event.
    if (s.busy) { busy = true; clear() }
    else task.defer(refresh)
  })
  tabs.Changed.Connect(() => task.defer(update))
  server.Connected.Connect(live => { connected = live; refresh() })
  for (const event of ["rpc.accelerator.changed", "rpc.swarm.changed", "session.agent.selected"]) {
    server.OnEvent(event, { allServers: true }).Connect(e => {
      const id = (e.data?.data ?? e.data)?.sessionID
      if (owner?.server === e.serverId && (!e.directory || e.directory === owner.directory) && (!id || id === owner.sessionID) && (last || timer)) refresh()
    })
  }
  task.defer(update)
  function current() {
    if (tip && same(owner, target()) && tab === activeTab() && eligible() && agent === selected()) return tip
  }
  return {
    enabled, changed, current,
    hint() {
      const paused = pauseReason()
      if (paused) return paused
      if (dismissed) return "Совет скрыт для этого запроса. Очисти поле, чтобы вернуть подсказки."
      if (composer.Text().length > maxDraft) return "Советы доступны для запросов до 4 000 символов."
      return "Совет появится над полем ввода, если для задачи пригодится другой режим или плагин."
    },
    // The previous advice may still be visible during the debounce interval.
    matches(t: Target, expected: Tip) {
      return same(t, owner) && current() === expected && last === intent(composer.Text())
    },
    dismiss() { dismissed = true; clear() },
  }
}
