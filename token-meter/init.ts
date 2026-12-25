import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { collectModels, estimate, grouped, hitRate, lastRate, latency, modelSpeed, short, speedLabel, taskTime, total } from "./metrics"
import type { Rate, Step, Usage } from "./metrics"
import { overview, history, models, palette } from "./panels"
import type { Chat, Ranking } from "./panels"

type Stream = {
  id: string; start: number; count: number; last: number; done?: boolean; rate?: Rate; samples: number[]
}
type Tab = "overview" | "history" | "models"
type Pilot = { sessionID: string; server: string; used: number; team: number; limit: number; label: string; active: boolean; started: number }

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const System = ctx.GetService("System")
  const Layout = ctx.GetService("Layout")
  const Popover = ctx.GetService("Popover")
  const Contracts = ctx.GetService("Contracts")
  const changed = ctx.CreateSignal()
  const refresh = ctx.CreateSignal()
  const allChats = ctx.CreateSignal()
  const panel = ctx.CreateSignal()
  const anchor = "token-meter-summary"
  const panelWidth = 426
  let narrowWidth = 360
  let routed = Sessions.Routed()
  let stream: Stream | undefined
  let currentStep: { id: string; start: number; wait?: number } | undefined
  let tick: TaskHandle | undefined
  let tab: Tab = "overview"
  let opened = 0
  let ranking: Ranking | undefined
  let page = 0

  function reset() {
    stream = undefined
    currentStep = undefined
    tab = "overview"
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
    return {
      version: `${session.serverId}:${session.id}:${chat.generation}:${chat.status}:${recent.generation}:${changed.Version()}:${revision}`,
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
      const text = compact ? `${chat.speed} т/с · ${chat.wait} · ${cache} · ${count} · ${timer}`
        : `${chat.speed} ток/с  ·  ${chat.wait}  ·  Кэш ${cache}  ·  Чат ${count}  ·  Задача ${timer}`
      const label = `${chat.speed} ток/с, до первого токена ${chat.wait}, кэш ${cache}, в чате ${count} токенов с кэшем, время задачи ${timer}`
      // Desktop replaces the root slot key; anchor to the child button.
      return ui.row({ align: "center", justify: "center", w: strip ? "full" : undefined }, [ui.button({
        key: anchor, variant: "ghost", size: "small", text, label: "Статистика: " + label, help: label,
        onPress: view.Handler(() => {
          if (!Popover.IsOpen("details")) {
            if (chat.status === "error") refresh.Fire()
            tab = "overview"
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

  function showOverview() {
    if (!Sessions.Routed()) return
    tab = "overview"; opened++; allChats.Fire(); refresh.Fire()
    Popover.Open({ id: "details", anchorKey: anchor, triggerKey: anchor, side: "bottom", align: Layout.Narrow() ? "center" : "end", gap: 8 })
  }
  Contracts.Provide("token-meter.overview", { open: showOverview })
  Contracts.RegistryChanged("autopilot.runs").Connect(() => {
    if (tab === "overview" && Popover.IsOpen("details")) panel.Fire()
  })
  ctx.AddPopover({
    id: "details", title: "Статистика токенов", width: panelWidth,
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
      function button(id: Tab, text: string) {
        const active = tab === id
        const select = view.Handler(() => {
          tab = id
          if (id === "models" && (ranking?.server !== server || (!ranking.pending && System.Now() - ranking.updated > 60000))) loadRanking(server)
          panel.Fire()
        })
        // Desktop paints its own surface-selected fill. Keep the tab semantics on the outer frame.
        const title = ui.text(text, { size: 13, weight: active ? "semibold" : "medium", color: active ? colors.base : colors.body })
        return ui.frame({ key: "meter-" + id, role: "tab", label: text, selected: active, focusable: true,
          onPress: select, keys: ["Enter"], onKey: select, h: 28, w: compact ? 68 : 80, radius: 6, center: true,
          hover: colors.raised, press: colors.line,
        }, [active ? ui.row({ w: "full", h: "full", center: true, radius: 6, fill: colors.ink }, [title]) : title])
      }
      const body = tab === "history" ? history(view, Server, System, server, allChats.Version(), opened, compact)
        : tab === "models" && ranking?.server === server ? view.Memo("models", `${server}:${revision}:${view.dark}`, () =>
          ranking && models(view, ranking, page, p => { page = p; panel.Fire() }, () => loadRanking(server)))
        : overview(view, Server, session, chat, allChats.Version(), compact)
      const timerHelp = chat.timer.running ? "Задача выполняется. Время с начала запроса" : "Длительность последней задачи"
      return ui.col({ w: width, pad: compact ? 10 : 16, gap: 14, fill: colors.base, radius: 15, shadow: "floating", border: colors.outline, borderWidth: 1 }, [
        ui.row({ w: "full", align: "center", justify: "between" }, [
          ui.frame({ direction: "row", role: "group", label: "Раздел статистики", focusGroup: true, gap: 2, pad: 3, fill: colors.inset, radius: 9, align: "center" }, [
            button("overview", "Сводка"), button("history", "История"), button("models", "Модели"),
          ]),
          ui.row({ role: "timer", gap: 6, pr: compact ? 1 : 4, align: "center", help: timerHelp, label: timerHelp + ": " + chat.timer.text }, [
            !(compact && chat.timer.text.length > 7) && ui.icon(chat.timer.running || chat.timer.text === "—" ? "clock" : "circle-check", { color: colors.secondary, size: 15 }),
            ui.text(chat.timer.text, { tabular: true, size: compact ? 14 : 16, color: colors.ink, weight: "semibold" }),
          ]),
        ]),
        pilot && ui.col({ w: "full", gap: 5 }, [
          ui.row({ w: "full", align: "center", justify: "between" }, [
            ui.text("AutoPilot · " + pilot.label, { color: colors.ink, size: 12, weight: "medium" }),
            ui.text(`${short(pilot.used)} / ${short(pilot.limit)}`, { color: colors.ink, size: 12, tabular: true }),
          ]),
          ui.text(`Задача: ${grouped(pilot.used - pilot.team)} в чате  ·  ${grouped(pilot.team)} в Swarm`, { color: colors.secondary, w: "full", size: 12, wrap: true }),
        ]),
        body,
      ])
    },
  })
})
