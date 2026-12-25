// A budget is shared by all model steps in one execution, including Swarm.
function limits(tokens) {
  if (!Number.isSafeInteger(tokens) || tokens < 1) throw Error('Укажи целое число токенов больше нуля.')
  if (tokens <= 100_000) return { tokens, steps: 20, fixes: 1 }
  if (tokens <= 1_000_000) return { tokens, steps: 60, fixes: 2 }
  return { tokens, steps: 120, fixes: 3 }
}
const fixed = { million: limits(1_000_000), five: limits(5_000_000) }
export const presets = [...Object.keys(fixed), 'custom']
export function budgetSettings(preset = 'million', custom) {
  if (!presets.includes(preset)) throw Error('Неизвестный бюджет.')
  const budgets = { ...fixed }
  if (custom !== undefined || preset === 'custom') budgets.custom = limits(custom)
  return { preset, budgets }
}
export function restoreSettings(saved) {
  // Preserve explicit limits from 0.1.0 without increasing spending on upgrade.
  const legacy = { small: 100_000, normal: 500_000, large: 2_000_000 }
  if (typeof saved === 'string' && Object.hasOwn(legacy, saved)) return budgetSettings('custom', legacy[saved])
  if (presets.includes(saved?.preset)) {
    try { return budgetSettings(saved.preset, saved.custom) } catch { /* Invalid stored value. */ }
  }
  return budgetSettings()
}
export const total = t => (t?.input ?? 0) + (t?.output ?? 0) + (t?.reasoning ?? 0) + (t?.cache?.read ?? 0) + (t?.cache?.write ?? 0)
const labels = {
  plan: 'Планирование', work: 'Выполнение', check: 'Проверка', fix: 'Исправление', passed: 'Проверено',
  blocked: 'Нужен ответ', failed: 'Не прошла проверка', incomplete: 'Без проверки', limit: 'Лимит исчерпан',
  stopped: 'Остановлено', error: 'Ошибка',
}
const final = new Set(['passed', 'blocked', 'failed', 'limit', 'stopped', 'error', 'incomplete'])
const edits = new Set(['patch', 'apply_patch', 'write', 'edit'])
const needsTests = /\b(?:run|rerun|execute) (?:the |all )?(?:unit |integration )?tests?\b|\b(?:npm|bun|pnpm|yarn|go|cargo|dotnet) (?:run )?test\b|\bpytest\b|\bnode --test\b|(?:запуст|прогон|прогна|прогони|проверь|выполни)[^.!?\n]{0,36}тест/i
export class Run {
  constructor(sessionID, started, { preset, budgets }, initial, request = '') {
    this.sessionID = sessionID
    this.started = started
    this.preset = preset
    this.limit = budgets[preset]
    this.phase = 'plan'
    this.plan = []
    this.note = ''
    this.active = true
    this.paused = false
    this.hasTeam = false
    this.steps = this.fixes = this.used = this.team = this.reminders = 0
    this.workers = new Set()
    this.accounts = new Map([[sessionID, { base: total(initial), steps: 0, counted: 0 }]])
    this.receipts = new Set()
    this.checks = new Set()
    this.needsTests = needsTests.test(request)
    this.failedCheck = false
  }
  get final() { return final.has(this.phase) }
  // OpenCode emits cumulative usage and individual step receipts in either order.
  // The high-water mark includes auxiliary calls and never charges a step twice.
  charge(id, sessionID, tokens, primary = true) {
    if (!this.active || (primary && (!id || this.receipts.has(id)))) return false
    if (sessionID !== this.sessionID && !this.workers.has(sessionID)) return false
    const account = this.accounts.get(sessionID) ?? { base: 0, steps: 0, counted: 0 }
    if (primary) { this.receipts.add(id); this.steps++; account.steps += total(tokens) }
    const amount = primary ? account.steps : total(tokens) - account.base
    const n = Math.max(0, amount - account.counted)
    if (!primary && n === 0) return false
    account.counted += n
    this.accounts.set(sessionID, account)
    this.used += n
    if (sessionID !== this.sessionID) this.team += n
    if (this.used >= this.limit.tokens || this.steps >= this.limit.steps) this.phase = 'limit'
    return true
  }
  observe({ tool, status, result, input }, worker = false) {
    if (!this.active || this.final || tool === 'autopilot') return
    // A later Swarm correction invalidates the coordinator's previous checks.
    // The worker's own reads and searches cannot verify the integrated result.
    if (worker) {
      if (edits.has(tool)) this.checks.clear()
      return
    }
    if (tool === 'swarm' && ['add', 'review'].includes(input?.action) && status === 'completed') this.hasTeam = true
    if (tool === 'question' || status === 'error') this.paused = true
    if (this.phase !== 'check') return
    if (edits.has(tool) || tool === 'post_message' || (tool === 'swarm' && input?.action === 'add')) {
      this.checks.clear()
      return
    }
    if (['question', 'swarm', 'swarm_wait', 'read_board', 'skill'].includes(tool)) return
    const m = result?.metadata ?? {}
    const code = m.exitCode ?? m.exit ?? m.code
    if (status !== 'completed' || (tool === 'shell' && (code !== 0 || m.background === true || input?.background === true))) {
      this.failedCheck = true
    } else this.checks.add(tool)
  }
  advance({ action, plan, note }) {
    if (!this.active || this.final) throw Error('Этапы закрыты. Дай итоговый ответ.')
    const detail = typeof note === 'string' ? note.trim().slice(0, 400) : ''
    if (action === 'plan') {
      if (this.phase !== 'plan' || !Array.isArray(plan) || plan.length < 1 || plan.length > 6 ||
          plan.some(s => typeof s !== 'string' || !s.trim() || s.length > 120)) throw Error('Нужен один план из 1–6 коротких пунктов.')
      this.plan = plan.map(s => s.trim())
      this.needsTests ||= this.plan.some(s => needsTests.test(s))
      this.phase = 'work'
    } else if (action === 'blocked' && detail) this.phase = 'blocked'
    else if (action === 'check' && ['work', 'fix'].includes(this.phase)) {
      this.checks.clear()
      this.failedCheck = false
      this.phase = 'check'
    } else if (action === 'pass' && this.phase === 'check' && detail) {
      if (this.failedCheck) throw Error('Есть неуспешная проверка. Вызови fail с причиной.')
      if (!this.checks.size) throw Error('После check нужна проверка инструментом. Если она невозможна, вызови blocked.')
      if (this.needsTests && !this.checks.has('shell')) throw Error('Запуск тестов требует успешной команды shell после check. Если он невозможен, вызови blocked.')
      this.phase = 'passed'
    } else if (action === 'fail' && this.phase === 'check' && detail) {
      if (this.fixes >= this.limit.fixes) this.phase = 'failed'
      else { this.fixes++; this.phase = 'fix' }
    } else throw Error('Проверь порядок plan → check → pass/fail и укажи note для результата или блокировки.')
    this.note = detail
    this.paused = false
  }
  remind() {
    if (!this.active || this.final || this.paused || !this.plan.length || this.reminders >= 2 || this.steps + 1 >= this.limit.steps) return false
    this.reminders++
    return true
  }
  close(outcome) {
    if (!this.active) return
    this.active = false
    if (this.phase !== 'limit') {
      if (outcome === 'interrupted') this.phase = 'stopped'
      else if (outcome !== 'succeeded') this.phase = 'error'
      else if (!this.final) this.phase = 'incomplete'
    }
    this.receipts.clear()
    this.accounts.clear()
  }
  snapshot() {
    const { sessionID, started, preset, phase, active, fixes, steps, used, team } = this
    return { sessionID, started, preset, phase, label: labels[phase], active, fixes, steps, used, team,
      members: this.workers.size, limit: this.limit.tokens }
  }
  instruction() {
    return `AutoPilot state: ${this.phase}. Planned items: ${this.plan.length}. Checks since check: ${[...this.checks].join(', ') || 'none'}. Failed check: ${this.failedCheck}. Remaining shared budget: ${Math.max(0, this.limit.tokens - this.used)} tokens including cache, ${Math.max(0, this.limit.steps - this.steps)} model steps, ${this.limit.fixes - this.fixes} fixes. ${this.final ? 'Finish now with a truthful summary, including any limitations.' : ''}`
  }
}
