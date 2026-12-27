import ui from '@opencode/ui'
import type { Entry, Hit, Phase, Provider, Report, Snapshot, Source, Topic } from './types'

export type Tab = 'search' | 'sources' | 'history'
type Actions = {
  width: number; full: boolean; editor: Editor; project: string; active: boolean; offline: boolean
  tab: Tab; topic: Topic; deep: boolean; submitted: boolean; confirm: boolean; saving: boolean; writable: boolean
  expanded: string; error: string
  navigate(next: Tab): void; setTopic(next: Topic): void; setDeep(value: boolean): void; submit(refresh?: boolean): void
  stop(id: string): void; toggle(source: Provider, enabled: boolean): void; select(item: Entry): void
  expand(url: string): void; copy(text: string): void; open(url: string): void
  refresh(): void; resize(): void; ask(value: boolean): void; clear(): void
}
const strong = 'text-strong', muted = 'text-base', line = 'border-weak'
const row = { w: 'full', align: 'center', gap: 8 } as const
const fill = { grow: 1, minW: 0, truncate: true } as const
const divider = () => ui.box({ h: 1, w: 'full', fill: line })
const note = (text: string) => ui.text(text, { size: 12, lineHeight: 18, color: muted, w: 'full', wrap: true })
const time = (ms: number) => ms < 1000 ? `${ms} мс` : `${String(Math.round(ms / 100) / 10).replace('.', ',')} с`
const names: Record<Topic, string> = { auto: 'Автовыбор', code: 'Код', docs: 'Документация', design: 'Дизайн', science: 'Наука', news: 'Новости', general: 'Общий поиск' }
const tabs: [Tab, string][] = [['search', 'Поиск'], ['sources', 'Источники'], ['history', 'История']]
const status: Record<Phase, string> = { running: 'Поиск…', ok: 'Готово', empty: 'Нет совпадений', error: 'Ошибка', stopped: 'Остановлено' }
const modes = { research: 'Исследование', search: 'Поиск', read: 'Чтение' }
const origin = { panel: 'Панель', chat: 'Чат', mcp: 'MCP' }

function mark(color: Color, size: number) {
  return ui.canvas({ w: size, h: size, viewBox: [20, 20], shapes: [
    { kind: 'path', d: 'M2 5l6 12 9-14M11 4l6-1 .6 6M5 5l3.4 6.6L11 8', stroke: color, strokeWidth: 1.55, join: 'round', cap: 'round' },
  ] })
}
export function launcher(view: View, on: boolean, toggle: () => void) {
  const press = view.Handler(toggle), color = on ? 'text-chrome' : 'text-muted'
  return ui.col({ w: 'full' }, [ui.frame({ key: 'vector-launch', label: 'Vector', role: 'button', help: 'Поиск и исследования проекта',
    w: 'full', h: 28, px: 8, radius: 6, align: 'center', gap: 8, direction: 'row', focusable: true,
    keys: ['Space', 'Enter'], onPress: press, onKey: press, hover: 'surface-hover', press: 'surface-press', fill: on ? 'surface-selected' : undefined }, [
    mark(color, 16), ui.text('Vector', { size: 13, weight: on ? 'medium' : 'regular', color, ...fill }),
  ])])
}

function toggle(view: View, key: string, name: string, on: boolean, disabled: boolean, change: () => void) {
  const press = view.Handler(() => { if (!disabled) change() })
  return ui.frame({ key, role: 'switch', label: (on ? 'Выключить ' : 'Включить ') + name, h: 26, w: 32, center: true,
    cursor: disabled ? 'not-allowed' : 'pointer', focusable: !disabled, disabled, opacity: disabled ? .5 : 1,
    onPress: press, keys: ['Space', 'Enter'], onKey: press }, [
    ui.row({ w: 29, h: 17, radius: 9, px: 2, align: 'center', justify: on ? 'end' : 'start', fill: on ? strong : '#777777' }, [
      ui.box({ w: 13, h: 13, radius: 7, fill: on ? 'bg-base' : '#FFFFFF', layout: !view.reducedMotion }),
    ]),
  ])
}

function form(view: View, a: Actions, locked: boolean) {
  const empty = !a.editor.Text().trim(), tiny = a.width < 395
  const run = () => { if (!locked && !empty && !a.submitted) a.submit() }
  return ui.col({ w: 'full', gap: 10 }, [
    ui.row(row, [
      ui.field({ key: 'vector-query', editor: a.editor, label: 'Публичный запрос или ссылка', clearable: true, icon: 'magnifying-glass',
        placeholder: tiny ? 'Слова или ссылка…' : 'Ключевые слова или ссылка на документацию…', grow: 1, minW: 0, onSubmit: run }),
      ui.button({ key: 'vector-run', text: 'Найти', variant: 'contrast', disabled: locked || empty || a.submitted, loading: a.submitted, onPress: run }),
    ]),
    ui.row({ ...row, wrap: true }, [
      ui.select({ key: 'vector-topic', label: 'Тема', w: tiny ? 113 : 145, options: Object.entries(names).map(([value, label]) => ({ value, label })),
        value: a.topic, disabled: a.submitted, onChange: e => a.setTopic(e.value as Topic) }),
      toggle(view, 'vector-deep', 'исследование', a.deep, a.submitted, () => a.setDeep(!a.deep)),
      ui.text('Исследование', { size: 12, color: a.deep ? strong : muted, help: 'Больше источников и фрагменты найденных страниц' }),
      ui.box({ grow: 1 }),
      ui.button({ key: 'vector-bypass', icon: 'refresh', label: 'Найти без кэша', help: 'Повторить запрос без кэша', size: 'small', variant: 'ghost',
        disabled: locked || empty || a.submitted, onPress: () => a.submit(true) }),
    ]),
  ])
}

function result(hit: Hit, i: number, name: (id: Provider) => string, a: Actions) {
  const open = a.expanded === hit.url, host = hit.url.split('/')[2]
  const detail = [[hit.source, ...(hit.also ?? [])].map(name).join(' + '), host, hit.detail].filter(Boolean).join('  ·  ')
  return ui.frame({ w: 'full', gap: 6, pt: 12, pb: 14, border: line, borderSides: [1, 0, 0, 0] }, [
    ui.row(row, [
      ui.text(String(i + 1).padStart(2, '0'), { size: 12, tabular: true, color: muted }),
      ui.text(hit.title, { size: 14, weight: 'medium', grow: 1, minW: 0, wrap: true, selectable: true, color: strong }),
      ui.button({ key: `vector-copy-${i}`, icon: 'copy', size: 'small', variant: 'ghost', label: 'Скопировать ссылку', help: 'Скопировать ссылку', onPress: () => a.copy(hit.url) }),
      ui.button({ key: `vector-link-${i}`, icon: 'arrow-up-right', size: 'small', variant: 'ghost', label: 'Открыть ' + host, help: hit.url, onPress: () => a.open(hit.url) }),
    ]),
    ui.text(detail, { w: 'full', truncate: true, size: 12, color: muted, help: detail }),
    !!(hit.snippet || hit.excerpt) && ui.text(open && hit.excerpt ? hit.excerpt : hit.snippet, { w: 'full', wrap: true, selectable: true, size: 13, lineHeight: 20, color: strong }),
    !!hit.readError && note(hit.readError),
    !!hit.excerpt && hit.excerpt !== hit.snippet && ui.row({ ...row, wrap: true }, [
      ui.button({ key: `vector-expand-${i}`, text: open ? 'Свернуть' : 'Читать фрагмент', size: 'small', variant: 'outline', onPress: () => a.expand(hit.url) }),
      open && ui.button({ key: `vector-cite-${i}`, text: 'Копировать с URL', size: 'small', variant: 'ghost', onPress: () => a.copy(hit.excerpt + '\n' + hit.url) }),
    ]),
  ])
}

function route(report: Report, sources: Source[], a: Actions) {
  const name = (id: Provider) => sources.find(s => s.id === id)?.title ?? id
  const running = report.phase === 'running', compact = a.width < 440
  return ui.col({ w: 'full' }, [
    ui.row({ ...row, pt: 4, pb: 5 }, [
      ui.text(report.query, { ...fill, role: 'heading', size: 16, color: strong, weight: 'semibold', help: report.query }),
      running ? ui.button({ key: 'vector-stop', text: 'Стоп', size: 'small', icon: 'stop', disabled: a.saving || !a.writable, variant: 'outline', onPress: () => a.stop(report.id) }) :
        ui.text(time(report.ms), { size: 12, color: muted, tabular: true }),
    ]),
    note([report.plan.reason, modes[report.mode], origin[report.origin]].join('  ·  ')),
    ui.col({ w: 'full', py: 12, role: 'status' }, report.steps.map((s, i) => {
      const outcome = s.error || (s.phase === 'ok' ? (s.kind === 'read' ? 'Прочитано' : `Найдено: ${s.count}`) : status[s.phase])
      const extra = s.kind === 'fallback' ? 'запасной' : s.kind === 'read' ? 'чтение' : ''
      return ui.row({ ...row, minH: 28 }, [
        ui.canvas({ w: 20, h: 28, viewBox: [20, 28], shapes: [
          { kind: 'path', d: `M4 ${i === 0 ? 6 : 0}V14Q4 20 10 20H16` + (i < report.steps.length - 1 ? 'M4 14V28' : ''), stroke: 'border-base', strokeWidth: 1.2, cap: 'round' },
        ] }),
        ui.icon(s.phase === 'ok' ? 'circle-check' : s.phase === 'error' ? 'circle-exclamation' : s.phase === 'running' ? 'clock' : 'dash', { size: 14, color: s.phase === 'ok' ? strong : muted }),
        ui.text(name(s.source) + (extra && !compact ? ' · ' + extra : ''), { ...fill, color: strong, size: 12, weight: 'medium' }),
        ui.text(outcome, { size: 12, color: muted, maxW: compact ? 92 : 213, truncate: true, help: outcome }),
        ui.text(s.cached ? 'Кэш' : s.phase === 'running' ? '…' : time(s.ms), { w: 56, size: 12, tabular: true, color: muted, textAlign: 'end' }),
      ])
    })),
    !running && !report.hits.length && note(report.phase === 'empty' ? 'Ничего не найдено. Попробуй другую тему или более короткий запрос.' : report.phase === 'error' ? 'Не удалось получить результаты. Проверь источники или повтори поиск.' : status[report.phase]),
    !!report.hits.length && ui.row({ ...row, pb: 8 }, [
      ui.text(`Результаты · ${report.count}`, { ...fill, role: 'heading', size: 13, weight: 'medium', color: strong }),
      ui.button({ key: 'vector-copy-all', text: 'Копировать ссылки', size: 'small', variant: 'ghost', onPress: () => a.copy(report.hits.map(h => h.url).join('\n')) }),
    ]),
    ...report.hits.map((h, i) => result(h, i, name, a)),
  ])
}

function sources(view: View, state: Snapshot, a: Actions, busy: boolean) {
  return ui.col({ w: 'full', gap: 4 }, [
    note('Выбор сохраняется для проекта. Справа — успешные ответы и среднее время за текущий запуск.'),
    ...state.sources.map(s => ui.frame({ ...row, direction: 'row', py: 10, border: line, borderSides: [0, 0, 1, 0] }, [
      ui.col({ grow: 1, minW: 0, gap: 3 }, [
        ui.text(s.title, { size: 13, weight: 'medium', color: s.enabled ? strong : muted, w: 'full', truncate: true }),
        note(s.available ? s.description : 'Для подключения задай VECTOR_SEARXNG_URL'),
      ]),
      s.calls > 0 && ui.col({ gap: 3, align: 'end' }, [
        ui.text(`${s.success}/${s.calls}`, { color: strong, size: 12, tabular: true }), ui.text(time(s.meanMs), { color: muted, size: 12, tabular: true }),
      ]),
      toggle(view, 'vector-source-' + s.id, s.title, s.enabled, busy || !s.available, () => a.toggle(s.id, !s.enabled)),
    ])),
  ])
}

function history(view: View, state: Snapshot, a: Actions, busy: boolean) {
  return ui.col({ w: 'full', gap: 6 }, [
    note('Последние 20 запросов этого проекта хранятся в памяти сервера. Открытие записи не повторяет запрос.'),
    ...state.history.map(item => {
      const press = view.Handler(() => a.select(item))
      return ui.frame({ key: 'vector-history-' + item.id, role: 'button', label: item.query, w: 'full', py: 10, px: 7, radius: 6, gap: 5,
        focusable: true, hover: 'surface-hover', onPress: press, keys: ['Enter', 'Space'], onKey: press }, [
        ui.row(row, [ui.text(item.query, { ...fill, size: 14, weight: 'medium', color: strong }), ui.icon('chevron-right', { size: 14, color: muted })]),
        note([modes[item.mode], origin[item.origin], item.phase === 'ok' ? `Результатов: ${item.count}` : status[item.phase], item.phase !== 'running' && time(item.ms)].filter(Boolean).join('  ·  ')),
      ])
    }),
    !state.history.length && note('Запросов пока нет.'),
    !!state.history.length && divider(),
    !!state.history.length && (a.confirm ? ui.col({ w: 'full', gap: 10 }, [
      note('Удалить историю, кэш и статистику Vector для этого проекта?'),
      ui.row({ ...row, wrap: true }, [ui.button({ key: 'vector-cancel', text: 'Отмена', variant: 'outline', onPress: () => a.ask(false) }),
        ui.button({ key: 'vector-confirm', text: 'Очистить', disabled: busy, variant: 'contrast', onPress: a.clear })]),
    ]) : ui.button({ key: 'vector-clear', text: 'Очистить историю и кэш', icon: 'trash', disabled: busy, variant: 'ghost', onPress: () => a.ask(true) })),
  ])
}

export function dashboard(view: View, state: Snapshot | undefined, a: Actions) {
  const tiny = a.width < 410, locked = !a.writable || a.saving || !state || a.offline
  const busy = locked || a.submitted || !!state?.history.some(h => h.phase === 'running')
  const count = state?.sources.filter(s => s.enabled).length ?? 0
  const empty = !state?.report && a.tab === 'search'
  return ui.col({ w: 'full', h: 'full', fill: 'bg-base', align: 'center', clip: true }, [
    ui.col({ w: 'full', maxW: 900, grow: 1, minH: 0, px: tiny ? 10 : 20, pt: a.full ? 28 : 14, pb: 12, gap: 12 }, [
      ui.frame({ ...row, direction: 'row', gap: tiny ? 6 : 16, border: line, borderSides: [0, 0, 1, 0], focusGroup: true }, [
        a.full && !tiny && mark(strong, 21),
        a.full && !tiny && ui.text('Vector', { size: 19, weight: 'semibold', color: strong, pr: 12, role: 'heading' }),
        ...tabs.map(([id, label]) => {
          const on = a.tab === id, press = view.Handler(() => a.navigate(id))
          return ui.frame({ key: 'vector-' + id, role: 'tab', label, h: 36, focusable: true, selected: on, center: true, px: 2,
            hoverGroup: true, border: on ? strong : '#00000000', borderSides: [0, 0, 2, 0], keys: ['Enter', 'Space'], onPress: press, onKey: press }, [
            ui.text(label, { size: tiny ? 12 : 13, weight: 'medium', color: on ? strong : muted, hoverGroupColor: strong }),
          ])
        }),
        ui.box({ grow: 1 }),
        ui.button({ key: 'vector-size', icon: a.full ? 'close' : 'expand', label: a.full ? 'Закрыть' : 'Развернуть', variant: 'ghost', onPress: a.resize }),
      ]),
      a.tab === 'search' && a.active && form(view, a, locked),
      !!a.error && ui.text(a.error, { role: 'alert', color: strong, size: 13, wrap: true, w: 'full' }),
      (!a.active || a.offline || !state || empty) ? ui.col({ w: 'full', grow: 1, minH: 0, center: true, gap: 12 }, [
        mark(muted, 34),
        ui.text(!a.active ? 'Открой проект или чат' : a.offline ? 'Нет связи с Vector' : !state ? 'Подключение…' : a.submitted ? 'Выбираю источники…' : 'Что ищем?',
          { size: 16, weight: 'medium', role: 'status', color: strong }),
        a.offline && ui.button({ key: 'vector-reconnect', text: 'Повторить', variant: 'outline', onPress: a.refresh }),
        !!state && empty && !a.offline && ui.text(a.deep ? 'Vector опросит несколько источников и прочитает до трёх найденных страниц.' : 'Введи тему или ссылку. Vector выберет источники и покажет, какой из них что нашёл.',
          { w: 'full', maxW: 335, size: 13, lineHeight: 20, wrap: true, textAlign: 'center', color: muted }),
      ]) : ui.frame({ key: a.tab + (a.tab === 'search' ? state.report?.id : ''), w: 'full', grow: 1, minH: 0, scrollY: true, clip: true, pb: 10 }, [
        a.tab === 'sources' ? sources(view, state, a, busy) : a.tab === 'history' ? history(view, state, a, busy) : route(state.report!, state.sources, a),
      ]),
      divider(),
      ui.row({ ...row, role: 'status' }, [
        ui.text(a.project || 'Vector', { ...fill, size: 12, color: muted }),
        !!state && ui.text(`Источники: ${count}   ·   Кэш: ${state.cacheSize}`, { size: 12, color: muted, tabular: true }),
      ]),
    ]),
  ])
}
