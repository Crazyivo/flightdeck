import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { Project, scan, suggest } from '../accelerator/project.js'

const limit = 3
const cart = 'src/checkout/cart.js', tax = 'src/checkout/tax.js', test = 'tests/cart.test.js'
const shop = 'src/shop/settings.ts', admin = 'src/admin/settings.ts'
const login = 'src/auth/login.ts', token = 'src/auth/sessionToken.ts', config = 'src/api/HTTPServerConfig.ts'
const files = [
  cart, tax, test, shop, admin, login, token, config, 'src/checkout/cartoon.js', 'src/cart/view.js',
  'src/auth/session.ts', 'src/auth/token.ts', 'src/api/serverConfig.ts', 'src/npm.js', 'tools/run.ts',
  ...Array.from({ length: 12 }, (_, i) => [
    'cartPreview.js', 'cart.test.js', 'add-cart.js', 'taxRate.js', 'loginHistory.ts', 'login.test.ts',
    'settings.test.ts', 'server.ts', 'http_client.ts', 'config.ts', 'session.ts', 'index.js', 'test.ts',
  ].map(name => `src/modules/feature${i}/${name}`)).flat(),
].sort()

// Expected paths are hand-labelled, independent of the matcher and directory order.
const queries = [
  { id: 'exact', text: 'Fix src/checkout/cart.js.', expected: [cart], recent: [tax] },
  { id: 'windows', text: 'Открой `.\\src\\checkout\\cart.js:8:2`', expected: [cart] },
  { id: 'mention', text: 'Открой @src/checkout/cart.js', expected: [cart] },
  { id: 'mention-name', text: 'Проверь @settings.ts для admin', expected: [admin], recent: [shop] },
  { id: 'missing-mention', text: 'Открой @examples/checkout/cart.js', expected: [] },
  { id: 'pair', text: 'Compare src/checkout/cart.js and src/checkout/tax.js', expected: [cart, tax] },
  { id: 'basename', text: 'cart.js', expected: [cart], recent: [test] },
  { id: 'ambiguous', text: 'settings.ts', expected: [shop, admin], recent: [admin], first: admin },
  { id: 'qualified', text: 'Open settings.ts for shop', expected: [shop], recent: [admin] },
  { id: 'ru-cart', text: 'Исправь скидку в корзине, запусти npm test', expected: [cart], recent: [test] },
  { id: 'ru-login', text: 'Сбой при входе', expected: [login] },
  { id: 'ru-session', text: 'Обнови токен сессии', expected: [token] },
  { id: 'identifier', text: 'http_server_config', expected: [config] },
  { id: 'absent', text: 'src/checkout/missing.js', expected: [], recent: [cart] },
  { id: 'ignored', text: 'src/archive/cart.js', expected: [] },
  { id: 'noise', text: 'Please fix the bug and run npm test', expected: [], recent: [test] },
  { id: 'ru-noise', text: 'Проверь файлы и запусти тесты', expected: [], recent: [shop] },
  { id: 'unrelated', text: 'Объясни алгоритм сортировки', expected: [], recent: [cart, login] },
]

export async function withFixture(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'flightdeck-bench-'))
  try {
    await writeFile(path.join(dir, '.gitignore'), 'src/archive/\n')
    for (const file of [...files, 'src/archive/cart.js', 'node_modules/pkg/cart.js', 'private/cart.js']) {
      const dest = path.join(dir, file)
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, '')
    }
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

// A literal path search, not suggest() on a fresh array: that would build a token index.
function linear(paths, text, recent) {
  const words = text.toLowerCase().replaceAll('\\', '/').match(/[\p{L}\d_./-]+/gu) ?? []
  const terms = new Set(words.map(w => w.replace(/^\.\/|\.+$/g, '')).filter(w => w.length > 1))
  const matches = []
  for (const file of paths) {
    const lower = file.toLowerCase()
    let hits = 0
    for (const term of terms) if (lower.includes(term)) hits++
    if (hits) matches.push({ file, hits, recent: recent.includes(file) })
  }
  matches.sort((a, b) => b.hits - a.hits || b.recent - a.recent || a.file.length - b.file.length)
  return matches.slice(0, limit).map(m => m.file)
}

export function score(tasks, answers) {
  let hits = 0, misses = 0, extras = 0, top1 = 0, quiet = 0
  const details = tasks.map(({ id, expected, first }, i) => {
    const actual = answers[i], missing = new Set(expected)
    const extra = actual.filter(file => !missing.delete(file)) // Count duplicate suggestions as extras.
    hits += expected.length - missing.size
    misses += missing.size
    extras += extra.length
    if (!expected.length && !actual.length) quiet++
    if (first ? actual[0] === first : expected.includes(actual[0])) top1++
    return { id, actual, missing: [...missing], extra }
  })
  return { hits, misses, extras, top1, quiet, details }
}

// Measure work inside the plugin separately from the end-to-end path queries.
// A fresh list makes each lookup cold even when the OS filesystem cache is warm.
async function components(dir, rounds) {
  const paths = Array.from({ length: 1499 }, (_, i) => `src/components/shared${i % 20}/uiComponent${i}.tsx`).concat(cart)
  const times = { basename: [], recursive: [], rootOnly: [] }
  for (let i = 0; i < rounds; i++) {
    const fresh = paths.slice(), start = performance.now()
    const answer = suggest(fresh, 'Проверь cart.js', [], limit)
    times.basename.push(performance.now() - start)
    if (!isDeepStrictEqual(answer, [cart])) throw Error('Unexpected filename match')
    for (const rootOnly of i % 2 ? [true, false] : [false, true]) {
      const t = performance.now()
      const index = await scan(dir, undefined, { rootOnly })
      times[rootOnly ? 'rootOnly' : 'recursive'].push(performance.now() - t)
      if (index.partial || !isDeepStrictEqual(index.checks, {}) || !isDeepStrictEqual(index.files, rootOnly ? [] : files)) {
        throw Error('Unexpected runner scan')
      }
    }
  }
  const median = values => {
    values.sort((a, b) => a - b)
    return (values[Math.floor((rounds - 1) / 2)] + values[Math.floor(rounds / 2)]) / 2
  }
  return { samples: rounds, paths: paths.length, basenameMs: median(times.basename),
    recursiveMs: median(times.recursive), rootOnlyMs: median(times.rootOnly) }
}

const modes = {
  linear: 'Без индекса: scan + буквальный поиск слов в путях',
  cold: 'Холодный: новый Project + get + suggest на запрос',
  warm: 'Тёплый: get + suggest после прогрева обоих индексов',
}

async function measure(dir, mode, times) {
  const warm = mode === 'warm' ? new Project(dir) : undefined
  const primed = await warm?.get()
  if (primed) suggest(primed.files, 'cart', [], limit)
  const answers = []
  for (const { text, recent = [] } of queries) {
    const start = performance.now()
    const index = mode === 'linear' ? await scan(dir) : await (warm ?? new Project(dir)).get()
    const answer = mode === 'linear' ? linear(index.files, text, recent) : suggest(index.files, text, recent, limit)
    times.push(performance.now() - start)
    if (index.partial || !isDeepStrictEqual(index.files, files)) throw Error('Unexpected benchmark fixture scan')
    if (warm && index !== primed) throw Error('Warm snapshot expired during measurement')
    answers.push(answer)
  }
  return answers
}

export async function benchmark(rounds = 3) {
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw RangeError('Expected a positive number of rounds')
  return withFixture(async dir => {
    const order = Object.keys(modes), answers = {}, results = {}
    const timings = Object.fromEntries(order.map(mode => [mode, []]))
    for (let round = 0; round < rounds; round++) {
      for (const mode of order) {
        const current = await measure(dir, mode, timings[mode])
        if (round && !isDeepStrictEqual(current, answers[mode])) throw Error(`Inconsistent results: ${mode}`)
        answers[mode] = current
      }
      order.push(order.shift()) // Rotate which mode runs first; never flush the OS cache.
    }
    for (const [mode, method] of Object.entries(modes)) {
      const times = timings[mode].sort((a, b) => a - b)
      const percentile = fraction => times[Math.ceil(times.length * fraction) - 1]
      results[mode] = { method, samples: times.length, p50Ms: percentile(.5), p95Ms: percentile(.95),
        ...score(queries, answers[mode]) }
    }
    const scope = 'Локальный поиск на синтетическом проекте. Кэш ОС не сбрасывается. Время ИИ не измеряется.'
    return { scope, files: files.length, limit, rounds, queries, results, components: await components(dir, rounds) }
  })
}

export function format(report, json = false) {
  if (json) return JSON.stringify(report, null, 2)
  const { scope, files, limit, rounds, queries, results, components: c } = report
  const positive = queries.filter(q => q.expected.length).length
  return [scope, `Файлов: ${files}. Лимит подсказок: ${limit}. Запросов: ${queries.length}, раундов: ${rounds}. Качество за один раунд:`,
    ...Object.values(results).map(r => `${r.method}: p50/p95 ${r.p50Ms.toFixed(3)}/${r.p95Ms.toFixed(3)} мс/запрос; ` +
      `пути: ${r.hits} найдено, ${r.misses} пропущено, ${r.extras} лишних; топ-1 ${r.top1}/${positive}, без шума ${r.quiet}/${queries.length - positive}`),
    `Поиск по имени без готового индекса (${c.paths} путей): медиана ${c.basenameMs.toFixed(3)} мс.`,
    `Обход проекта (${files} файлов), медиана: полный ${c.recursiveMs.toFixed(3)} мс, только корень ${c.rootOnlyMs.toFixed(3)} мс.`,
  ].join('\n')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await benchmark()
  console.log(format(report, process.argv.includes('--json')))
}
