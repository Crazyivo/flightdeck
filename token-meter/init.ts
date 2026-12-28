import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { aggregate, chatCharge, collectModels, estimate, expenses, grouped, hitRate, lastRate, latency, loadActivity, measured, modelSpeed, money, short, speedLabel, taskRows, taskTime, total } from "./metrics"
import type { Activity, ChatInfo, Entry, Model, Rate, Stats, Step, Usage } from "./metrics"
import { overview, history, models, groups, note, palette, statsPath } from "./panels"
import type { Chat, Ranking, Sort } from "./panels"
import { preferences } from "./preferences"

type Stream = {
  id: string; start: number; count: number; last: number; done?: boolean; rate?: Rate; samples: number[]
}
type Tab = "overview" | "history" | "models" | "agents" | "projects" | "prices" | "updates" | "settings"
type Pilot = { sessionID: string; server: string; used: number; team: number; limit: number; label: string; active: boolean; started: number }

export function setup(ctx: WindowContext) {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const System = ctx.GetService("System")
  const Layout = ctx.GetService("Layout")
  const Popover = ctx.GetService("Popover")
  const Contracts = ctx.GetService("Contracts")
  const Models = ctx.GetService("Models")
  const changed = ctx.CreateSignal()
  const refresh = ctx.CreateSignal()
  const allChats = ctx.CreateSignal()
  const panel = ctx.CreateSignal()
  const anchor = "token-meter-summary"
  const panelWidth = 448
  let narrowWidth = 360
  let viewportHeight = 800
  let routed = Sessions.Routed()
  let stream: Stream | undefined
  let currentStep: { id: string; start: number; wait?: number } | undefined
  let tick: TaskHandle | undefined
  let tab: Tab = "overview"
  let opened = 0
  let ranking: Ranking | undefined
  let page = 0
  let sort: Sort = "speed", usd = false, top = false
  let mode = "team"
  type Tasks = { entries: Entry[]; more: boolean; cursor?: string; version: number; pending?: boolean; failed?: boolean }
  let tasks: Tasks | undefined
  type List = { data: ChatInfo[]; cursor?: { next?: string } }
  type Older = { first?: string; cursor?: string; rows: ChatInfo[]; pending?: boolean; failed?: boolean }
  let older: Older | undefined
  let timing: { read: number; count: number; failed: number; pending: boolean } | undefined
  const times = new Map<string, Activity>()
  const prefs = preferences(ctx, () => { opened++; panel.Fire(); changed.Fire() }, () => {
    showOverview(); tab = "updates"; panel.Fire()
  })
  prefs.load()
  Models.Changed.Connect(() => prefs.load(false))

  function reset() {
    stream = undefined
    currentStep = undefined
    tab = "overview"
    page = 0
    mode = "team"; tasks = undefined
    times.clear(); timing = undefined; older = undefined
    prefs.load()
    task.delay(5, () => prefs.check())
    if (tick) task.cancel(tick)
    tick = undefined
    if (ranking?.server !== routed?.serverId || ranking?.pending) ranking = undefined
    refresh.Fire()
    allChats.Fire()
  }
  Sessions.RoutedChanged.Connect(() => task.defer(() => {
    const session = Sessions.Routed()
    if (session?.id === routed?.id && session?.serverId === routed?.serverId) return
    routed = session ?? null
    reset()
  }))
  Server.Connected.Connect(reset)

  function eventData(event: ServerEvent) {
    const data = event.data?.data ?? event.data
    if (routed && event.serverId === routed.serverId && data?.sessionID === routed.id) return data
  }

  Server.OnEvent("session.execution.started").Connect(event => {
    if (!eventData(event)) return
    stream = undefined
    currentStep = undefined
    refresh.Fire()
  })
  Server.OnEvent("session.step.started").Connect(event => {
    const data = eventData(event)
    if (!data) return
    stream = undefined
    currentStep = { id: data.assistantMessageID, start: event.data?.created ?? data.started ?? System.Now() }
    changed.Fire()
  })
  Server.OnEvent("session.step.first-token").Connect(event => {
    if (!currentStep || eventData(event)?.assistantMessageID !== currentStep.id) return
    currentStep.wait = (event.data?.created ?? System.Now()) - currentStep.start
    changed.Fire()
  })

  function onDelta(event: ServerEvent) {
    const data = eventData(event)
    if (!data || typeof data.delta !== "string" || !data.delta) return
    const now = System.Now()
    if (!stream || stream.id !== data.assistantMessageID) {
      // The first batch was generated before measurement began.
      stream = { id: data.assistantMessageID, count: 0, start: now, last: now, samples: [] }
      return
    }
    stream.count += estimate(data.delta)
    if (now - stream.last < 500) return
    stream.rate = { value: stream.count * 1000 / (now - stream.start), estimated: true }
    stream.samples.push(stream.rate.value)
    if (stream.samples.length > 48) stream.samples.shift()
    stream.last = now
    changed.Fire()
  }
  Server.OnEvent("session.text.delta").Connect(onDelta)
  Server.OnEvent("session.reasoning.delta").Connect(onDelta)
  Server.OnEvent("session.tool.input.delta").Connect(onDelta)
  Server.OnEvent("session.step.streamed").Connect(event => {
    if (!stream || eventData(event)?.assistantMessageID !== stream.id) return
    stream.done = true
    changed.Fire()
  })
  Server.OnEvent("session.usage.updated").Connect(event => {
    if (Popover.IsOpen("details")) allChats.Fire()
    if (eventData(event)) refresh.Fire()
  })
  function finish(event: ServerEvent) {
    const data = eventData(event)
    if (!data) return
    if (!data.assistantMessageID || data.assistantMessageID === stream?.id) stream = undefined
    if (!data.assistantMessageID || data.assistantMessageID === currentStep?.id) currentStep = undefined
    refresh.Fire()
  }
  Server.OnEvent("session.step.ended").Connect(finish)
  Server.OnEvent("session.step.failed").Connect(finish)
  Server.OnEvent("session.idle").Connect(finish)
  Server.OnEvent("session.execution.succeeded").Connect(finish)
  Server.OnEvent("session.execution.interrupted").Connect(finish)
  Server.OnEvent("session.execution.failed").Connect(finish)

  function readChat(session: Session): Chat {
    const path = "/api/session/" + Server.EncodeUri(session.id)
    const options = { server: session.serverId }
    const revision = `${session.usageMessageId ?? ""}:${session.busy}:${refresh.Version()}`
    const chat = Server.Resource<{ data: Usage }>(path, revision, options)
    const recent = Server.Resource<{ data: Step[] }>(path + "/message?type=assistant&order=desc&limit=2", revision, options)
    const steps = recent.json?.data ?? []
    const timer = taskTime(chat.json?.data?.time, System.Now())
    // One wakeup shared by the header and popover. Never invalidate network reads on a tick.
    if (timer.running && !tick) {
      tick = task.delay(1, () => {
        tick = undefined
        changed.Fire()
      })
    }
    const active = (session.busy || timer.running) && routed?.id === session.id && routed.serverId === session.serverId
    const live = active ? stream : undefined
    const rate = live?.rate ?? lastRate(steps)
    const latest = steps[0]?.time
    const wait = active && currentStep ? currentStep.wait : latest?.firstToken != null ? latest.firstToken - latest.created : undefined
    const prices = prefs.prices(session.serverId)
    const data = chat.json?.data, usage = session.usage
    const limit = session.usageProviderId && session.usageModelId && Models.Get(session.usageProviderId, session.usageModelId)?.contextLimit
    const used = usage && usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite
    const context = limit && used != null ? `${Math.round(used * 100 / limit)}%` : "—"
    const history = session.id === routed?.id && session.serverId === routed.serverId && tasks?.version === refresh.Version() && tasks.entries.length ? tasks : undefined
    return {
      prices, context, bill: chatCharge({ tokens: data?.tokens, cost: data?.cost, model: data?.model ?? steps[0]?.model }, prices, history && !history.more ? history.entries : undefined),
      history,
      version: `${session.serverId}:${session.id}:${chat.generation}:${chat.status}:${recent.generation}:${changed.Version()}:${revision}:${prefs.visible.Version()}:${context}:${history?.entries.length}:${history?.more}`,
      status: chat.status, tokens: chat.json?.data?.tokens, started: chat.json?.data?.time?.busy, timer, speed: speedLabel(rate),
      wait: active && currentStep && wait == null ? "…" : latency(wait),
      samples: live?.samples ?? [], live: !!live?.rate && !live.done, estimated: !!rate?.estimated,
    }
  }

  function summary(view: View, session: Session | null, compact: boolean, strip: boolean) {
    if (!session) return null
    const chat = readChat(session)
    return view.Memo("summary", `${chat.version}:${compact}:${strip}`, () => {
      const count = chat.tokens ? short(total(chat.tokens)) : chat.status === "loading" ? "…" : "—"
      const cache = hitRate(chat.tokens)
      const timer = chat.timer.text
      const cost = chat.bill.known ? money(chat.bill) : "$ —"
      const parts = { speed: chat.speed + (compact ? " т/с" : " ток/с"), wait: chat.wait, cache: compact ? cache : "Кэш " + cache,
        tokens: compact ? count : "Чат " + count, cost, timer: compact ? timer : "Задача " + timer, context: "Конт. " + chat.context }
      const flags = prefs.visible.Get()
      const text = flags.filter(k => !compact || flags.length <= 4 || k !== "wait" && k !== "cache" && k !== "context").map(k => parts[k]).join(" · ")
      const label = `${chat.speed} ток/с, до первого токена ${chat.wait}, кэш ${cache}, контекст ${chat.context}, в чате ${count} токенов с кэшем, ${chat.bill.known ? "оценка " + cost : "цена неизвестна"}, время задачи ${timer}`
      // Desktop replaces the root slot key; anchor to the child button.
      return ui.row({ align: "center", justify: "center", w: strip ? "full" : undefined }, [ui.button({
        key: anchor, variant: "ghost", size: "small", text, label: "Статистика: " + label, help: label,
        onPress: view.Handler(() => {
          if (!Popover.IsOpen("details")) {
            if (chat.status === "error") refresh.Fire()
            tab = "overview"; page = 0
            opened++
            allChats.Fire()
          }
          Popover.Toggle({ id: "details", anchorKey: anchor, triggerKey: anchor, side: "bottom", align: strip ? "center" : "end", gap: 8 })
        }),
      })])
    })
  }

  ctx.AddSlot({
    id: "summary", at: "session.header", order: 5,
    render(view, props) {
      if (Layout.Narrow()) return null
      const session = props.sessionId ? Sessions.Get(props.sessionId, props.server) : Sessions.Routed()
      return summary(view, session, !!props.compact, false)
    },
  })
  ctx.AddSlot({
    id: "narrow", at: "window.top",
    render(view, props) {
      if (!Layout.Narrow()) return null
      const width = props.width ?? 600
      narrowWidth = Math.max(320, Math.min(panelWidth, width - 20))
      return summary(view, Sessions.Routed(), width < 470, true)
    },
  })
  // Popovers have no size props. The overlay receives the viewport without requiring window management access.
  ctx.AddSlot({
    id: "viewport", at: "window.overlay",
    render(_view, { height }) {
      if (height && height !== viewportHeight) {
        viewportHeight = height
        if (Popover.IsOpen("details")) task.defer(() => panel.Fire())
      }
      return null
    },
  })

  // Fetch a bounded sample only on demand. Keep numeric totals, never message text.
  function loadRanking(server: string) {
    const result: Ranking = { server, rows: [], pending: true, failed: 0, read: 0, updated: 0 }
    ranking = result
    page = 0
    panel.Fire()
    task.spawn(async () => {
      const options = { server, timeout: 8 }
      try {
        const list = await Server.RequestAsync<{ data: { id: string }[] }>("GET", "/api/session?limit=20&order=desc", undefined, options)
        if (!list.ok || !list.json?.data) { result.failed++; return }
        for (const session of list.json.data) {
          if (ranking !== result || tab !== "models" || !Popover.IsOpen("details")) {
            if (ranking === result) ranking = undefined
            return
          }
          const path = `/api/session/${Server.EncodeUri(session.id)}/message?type=assistant&order=desc&limit=10`
          try {
            const response = await Server.RequestAsync<{ data: Step[] }>("GET", path, undefined, options)
            if (response.ok && response.json?.data) collectModels(result.rows, response.json.data)
            else result.failed++
          } catch { result.failed++ }
          result.read++
          if (result.read % 4 === 0) panel.Fire()
        }
      } catch { result.failed++ }
      finally {
        if (ranking === result) {
          result.rows.sort((a, b) => modelSpeed(b) - modelSpeed(a))
          result.pending = false
          result.updated = System.Now()
          panel.Fire()
        }
      }
    })
  }

  // Fetch older pages only on request. Keep numeric data across tabs until the
  // next model step, dropping even in-flight results on a change of chat.
  function readTasks(session: Session) {
    if (!tasks || tasks.version !== refresh.Version()) tasks = { entries: [], more: true, version: refresh.Version() }
    const batch = tasks
    if (batch.pending || !batch.more) return
    batch.pending = true; batch.failed = false; panel.Fire()
    task.spawn(async () => {
      try {
        for (let i = 0; i < 4 && batch.more && tasks === batch && tab === "agents" && mode === "tasks" && Popover.IsOpen("details"); i++) {
          const path = `/api/session/${Server.EncodeUri(session.id)}/message?limit=20&` + (batch.cursor ? "cursor=" + Server.EncodeUri(batch.cursor) : "order=desc")
          const result = await Server.RequestAsync<{ data: Entry[]; cursor?: { next?: string } }>("GET", path, undefined, { server: session.serverId, timeout: 10 })
          if (!result.ok || !result.json?.data) throw Error("messages")
          if (tasks !== batch || batch.version !== refresh.Version()) return
          const { data, cursor } = result.json
          for (const { id, type, model, cost, tokens, time } of data) {
            if (type === "user" || type === "assistant" || type === "compaction") batch.entries.push({ id, type, model, cost, tokens, time })
          }
          batch.more = data.length === 20 && !!cursor?.next && cursor.next !== batch.cursor
          batch.cursor = cursor?.next
        }
      } catch { batch.failed = true }
      finally { batch.pending = false; if (tasks === batch) { panel.Fire(); changed.Fire() } }
    })
  }

  function readOlder(server: string, first: string) {
    if (!older || older.first !== first) older = { rows: [], cursor: first, first }
    const batch = older, cursor = batch.cursor
    if (batch.pending || !cursor) return
    batch.pending = true; batch.failed = false; panel.Fire()
    task.spawn(async () => {
      try {
        const res = await Server.RequestAsync<List>("GET", "/api/session?limit=250&cursor=" + Server.EncodeUri(cursor), undefined, { server, timeout: 10 })
        if (!res.ok || !res.json?.data || res.json.cursor?.next === cursor) throw Error("sessions")
        for (const { id, parentID, title, agent, metadata, location, projectID, time, tokens, model, cost } of res.json.data) {
          batch.rows.push({ id, parentID, title, agent, metadata: { swarmOwner: metadata?.swarmOwner }, location: { directory: location?.directory }, projectID, time, tokens, model, cost })
        }
        batch.cursor = res.json.data.length === 250 ? res.json.cursor?.next : undefined
      } catch { batch.failed = true }
      finally { batch.pending = false; if (older === batch) panel.Fire() }
    })
  }

  function readTime(server: string, chats: ChatInfo[]) {
    if (timing?.pending) return
    const state = { read: 0, count: chats.length, failed: 0, pending: true }
    timing = state; panel.Fire()
    const active = () => timing === state && tab === "projects" && !top && Popover.IsOpen("details")
    task.spawn(async () => {
      for (const chat of chats) {
        if (!active()) break
        try {
          const value = await loadActivity(chat, Server, server, active)
          if (!active()) break
          times.set(chat.id, value)
        } catch { if (active()) state.failed++ }
        if (++state.read % 5 === 0) panel.Fire()
      }
      state.pending = false; if (timing === state) panel.Fire()
    })
  }

  function showOverview() {
    if (!Sessions.Routed()) return
    tab = "overview"; page = 0; opened++; allChats.Fire(); refresh.Fire()
    Popover.Open({ id: "details", anchorKey: anchor, triggerKey: anchor, side: "bottom", align: Layout.Narrow() ? "center" : "end", gap: 8 })
  }
  Contracts.Provide("token-meter.overview", { open: showOverview })
  Contracts.RegistryChanged("autopilot.runs").Connect(() => {
    if (tab === "overview" && Popover.IsOpen("details")) panel.Fire()
  })
  ctx.AddPopover({
    id: "details", title: "Token Meter · расходы и статистика", width: panelWidth,
    render(view) {
      const session = Sessions.Routed()
      if (!session) return null
      const chat = readChat(session)
      const server = session.serverId
      const revision = panel.Version()
      const width = Layout.Narrow() ? narrowWidth : panelWidth
      const compact = width < 398
      const colors = palette(view.dark)
      const pilot = tab === "overview" && session.agent?.toLowerCase() === "autopilot" && Contracts.List<Pilot>("autopilot.runs")
        .find(r => r.sessionID === session.id && r.server === session.serverId && r.active === session.busy && r.started === chat.started)
      function price(model?: Model) {
        prefs.edit(session!, model); tab = "prices"; panel.Fire()
      }
      function button(id: Tab, text: string, size?: number) {
        const active = tab === id
        const select = view.Handler(() => {
          if (tab !== id) page = 0
          tab = id
          if (id === "prices") price()
          if (id === "updates") prefs.showUpdates()
          if (id === "agents") { mode = "team"; prefs.loadExtras(session!) }
          if (id === "models" && (ranking?.server !== server || (!ranking.pending && System.Now() - ranking.updated > 60000))) loadRanking(server)
          panel.Fire()
        })
        // Desktop paints its own surface-selected fill. Keep the tab semantics on the outer frame.
        const title = ui.text(text, { size: compact ? 11 : 12, weight: active ? "semibold" : "medium", color: active ? colors.base : colors.body })
        return ui.frame({ key: "meter-" + id, role: "tab", label: text, selected: active, focusable: true,
          onPress: select, keys: ["Enter", "Space"], onKey: select, h: 28, w: size ?? (compact ? 56 : 78), radius: 6, center: true,
          hover: colors.raised, press: colors.line,
        }, [active ? ui.row({ w: "full", h: "full", center: true, radius: 6, fill: colors.ink }, [title]) : title])
      }
      const move = (p: number) => { page = p; panel.Fire() }
      function content(s: Session) {
        if (tab === "settings" || tab === "updates") return prefs.settings(view, tab === "updates")
        if (tab === "prices") return prefs.tariff(view, s)
        if (tab === "history") return history(view, Server, System, server, allChats.Version(), opened, compact, chat.prices, usd, () => { usd = !usd; panel.Fire() })
        if (tab === "models" && ranking?.server === server) {
          const stats = Server.Resource<{ data: Stats }>(statsPath, allChats.Version(), { server })
          return view.Memo("models", `${server}:${revision}:${view.dark}:${stats.generation}:${stats.status}`, () =>
            ranking && models(view, ranking, page, move, () => { allChats.Fire(); loadRanking(server) }, stats.json?.data, chat.prices, sort, next => { sort = next; move(0) }, price))
        }
        if (tab === "agents" || tab === "projects") {
          const agents = tab === "agents"
          const pick = ui.select({ key: "meter-mode", w: 184, label: "Расходы агентов", value: mode,
            options: [{ value: "team", label: "Команда чата" }, { value: "roles", label: "По ролям" }, { value: "tasks", label: "Задачи чата" }, { value: "chats", label: "Дорогие чаты" }],
            onChange: e => {
              mode = e.value ?? "team"; move(0)
              if (mode === "tasks" && tasks?.version !== refresh.Version()) readTasks(s)
              if (mode === "team" || mode === "roles") prefs.loadExtras(s)
            } })
          if (agents && mode === "tasks") {
            const batch = tasks?.version === refresh.Version() ? tasks : undefined
            const jump = (id: string) => {
              if (s.id !== Sessions.Routed()?.id) return
              Popover.Close(); ctx.GetService("Timeline").ScrollToMessage(s.id, id)
            }
            return ui.col({ w: "full", gap: 8 }, [pick,
              batch?.entries.length ? groups(view, taskRows(batch.entries, chat.prices, batch.more), page, move, true, jump) : null,
              (!batch || batch.more) && ui.button({ key: "meter-older", size: "small", disabled: !!batch?.pending,
                text: batch?.pending ? "Загружаю…" : batch?.failed ? "Повторить" : !batch ? "Обновить" : "Загрузить ещё", onPress: view.Handler(() => readTasks(s)) }),
              note(colors, batch?.failed ? "Не удалось прочитать часть сообщений." : "По убыванию расходов, между сообщениями пользователя. Стрелка открывает задачу. Сессии исполнителей учитываются отдельно."),
            ])
          }
          const list = Server.Resource<List>("/api/session?limit=250&order=desc", allChats.Version(), { server })
          if (!list.json?.data) return note(colors, list.status === "error" ? "Не удалось прочитать список чатов." : "Загружаю чаты…")
          const first = list.json.data.length === 250 ? list.json.cursor?.next : undefined
          const tail = first && older?.first === first ? older : undefined
          const more = tail ? tail.cursor : first
          const rows = aggregate([...list.json.data, ...tail?.rows ?? []], chat.prices, System.Now(), s.id, times)
          const unmeasured: ChatInfo[] = []
          if (!agents && !top) {
            // A project can span multiple folders. Only join aligned totals,
            // and request stats for the visible page, never the whole profile.
            for (const group of rows.projects.slice(page * 5, page * 5 + 5)) {
              for (const member of group.members ?? []) if (!measured(member, times)) unmeasured.push(member)
              if (!group.project) continue
              const stats = Server.Resource<{ data: Stats }>(statsPath + "&project=" + Server.EncodeUri(group.project), allChats.Version(), { server }).json?.data
              if (stats?.sessions == null || stats.sessions !== group.sessions || (stats.subagents ?? 0) + stats.sessions !== group.members?.length || !stats.tokens) continue
              if (group.count === stats.sessions) group.prompts ??= stats.prompts
              group.tokens = total(stats.tokens); group.bill = expenses(stats, chat.prices)
            }
          }
          const folders = !agents && !top
          return ui.col({ w: "full", gap: 9 }, [
            agents ? pick : ui.row({ w: "full", justify: "between", align: "center" }, [
              ui.text(top ? "Дорогие чаты" : "По папкам", { size: 14, weight: "semibold", color: colors.ink }),
              ui.button({ key: "meter-top", text: top ? "По папкам" : "Дорогие чаты", size: "small", variant: "ghost", onPress: view.Handler(() => { top = !top; move(0) }) }),
            ]),
            groups(view, agents ? mode === "team" ? rows.agents : mode === "roles" ? rows.roles : rows.top : top ? rows.top : rows.projects, page, move, agents),
            agents && (mode === "team" || mode === "roles") && prefs.extraRows(view, chat.prices),
            folders && (unmeasured.length > 0 || timing?.pending) && ui.button({ key: "meter-time", size: "small", disabled: !!timing?.pending,
              text: timing?.pending ? `Считаю время… ${timing.read} / ${timing.count}` : "Уточнить время и запросы на странице", onPress: view.Handler(() => readTime(server, unmeasured)) }),
            folders && !!timing?.failed && note(colors, `Пропущено сессий: ${timing.failed}. Повтори расчёт.`),
            more && ui.button({ key: "meter-older-chats", size: "small", disabled: !!tail?.pending, text: tail?.pending ? "Загружаю…" : tail?.failed ? "Повторить загрузку чатов" : "Загрузить более ранние чаты", onPress: view.Handler(() => readOlder(server, first!)) }),
            note(colors, (more ? "Показана часть истории. " : "") + (folders ? (unmeasured.length ? "Время по последним задачам. Уточнение учитывает всю историю запросов на странице." : "Время по истории запросов. Параллельные задачи учитываются один раз.") : "Цена по модели чата. Время по последним задачам. Роль по текущему агенту сессии.")),
          ])
        }
        return overview(view, Server, s, chat, allChats.Version(), compact)
      }
      const body = content(session)
      const timerHelp = chat.timer.running ? "Задача выполняется. Время с начала запроса" : "Длительность последней задачи"
      return ui.col({ w: width, pad: compact ? 10 : 14, gap: 8, fill: colors.base, radius: 15, shadow: "floating", border: colors.outline, borderWidth: 1 }, [
        ui.row({ w: "full", align: "center", justify: "between" }, [
          ui.frame({ direction: "row", role: "group", label: "Раздел статистики", focusGroup: true, gap: 2, pad: 3, fill: colors.inset, radius: 9, align: "center" }, [
            button("overview", "Сводка"), button("history", "История"), button("models", "Модели"), button("agents", "Агенты"), button("projects", "Проекты"),
          ]),
        ]),
        ui.row({ w: "full", align: "center", justify: "between" }, [
          ui.row({ gap: 1, align: "center" }, [button("prices", "Тарифы", compact ? 54 : 68), button("settings", "Строка", compact ? 51 : 68), button("updates", prefs.hasUpdate() ? "Обновить" : "Обновления", compact ? 79 : 99)]),
          ui.row({ role: "timer", gap: 5, pr: 4, align: "center", help: timerHelp, label: timerHelp + ": " + chat.timer.text }, [
            !(compact && chat.timer.text.length > 7) && ui.icon(chat.timer.running || chat.timer.text === "—" ? "clock" : "circle-check", { color: colors.secondary, size: 14 }),
            ui.text(chat.timer.text, { tabular: true, size: compact ? 13 : 14, color: colors.ink, weight: "semibold" }),
          ]),
        ]),
        pilot && ui.col({ w: "full", gap: 5 }, [
          ui.row({ w: "full", align: "center", justify: "between" }, [
            ui.text("AutoPilot · " + pilot.label, { color: colors.ink, size: 12, weight: "medium" }),
            ui.text(`${short(pilot.used)} / ${short(pilot.limit)}`, { color: colors.ink, size: 12, tabular: true }),
          ]),
          ui.text(`Задача: ${grouped(pilot.used - pilot.team)} в чате  ·  ${grouped(pilot.team)} в Swarm`, { color: colors.secondary, w: "full", size: 12, wrap: true }),
        ]),
        ui.col({ key: "meter-body-" + tab, w: "full", maxH: Math.max(130, Math.min(478, viewportHeight - 215) - (pilot ? 52 : 0)), scrollY: true }, [body]),
      ])
    },
  })
}

export default plugin.defineWindow(setup)
