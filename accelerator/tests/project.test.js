import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { Project, scan, suggest, visible } from '../project.js'

async function fixture(t, entries) {
  const dir = await mkdtemp(path.join(tmpdir(), 'accelerator '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [file, content] of Object.entries(entries)) {
    const dest = path.join(dir, file)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, content)
  }
  return dir
}

test('bounded project index skips ignored paths, nested repositories, links, hidden files and artifacts', async t => {
  const other = await fixture(t, { 'outside.ts': '' })
  const dir = await fixture(t, {
    '.gitignore': 'logs/\n**/*.local.js\n/root.md\n', 'src/.gitignore': 'omit.ts\n/sub/excluded.ts',
    'src/cart.ts': 'do not store this', 'src/root.md': '', 'src/omit.ts': '', 'src/sub/excluded.ts': '',
    'logs/output.json': '', 'src/test.local.js': '', 'root.md': '', 'vendor/x.ts': '', 'src/.git/config': '',
    'nested/.git': '', 'nested/file.py': '', 'dist/min.js': '', 'node_modules/a/a.ts': '', '.env.js': '',
    'creds.env.json': '', 'secrets.json': '', 'package-lock.json': '', 'build.min.js': '', 'home.html': '',
  })
  await symlink(other, path.join(dir, 'linked'), 'junction')
  assert.deepEqual((await scan(dir)).files, ['home.html'])
  await rm(path.join(dir, 'src/.git'), { recursive: true })
  const index = await scan(dir)
  assert.deepEqual(index.files, ['home.html', 'src/cart.ts', 'src/root.md'])
  assert.equal(index.partial, false)
  assert.doesNotMatch(JSON.stringify(index), /do not store this/)
  for (const file of ['../other.js', '/a.ts', 'a\\b.ts', 'question\n.txt', '.git/a.ts', 'C:/a.ts', 'private/key.ts']) assert(!visible(file))
})

test('only known script names are suggested, never command bodies', async t => {
  const dir = await fixture(t, { 'pnpm-lock.yaml': '', 'package.json': JSON.stringify({ scripts: {
    test: 'echo "Error: no test specified" && exit 1', lint: 'custom lint', 'type-check': 'custom types',
    build: 'custom script', deploy: 'unrelated',
  } }) })
  assert.deepEqual((await scan(dir)).checks, { typecheck: 'pnpm run type-check', build: 'pnpm run build', lint: 'pnpm run lint' })
  await writeFile(path.join(dir, 'package.json'), '{bad')
  const broken = await scan(dir)
  assert.equal(broken.partial, true); assert.deepEqual(broken.checks, {})
})

test('a parallel batch requires simple scripts and no lifecycle hooks, builds or unknown side effects', async t => {
  const dir = await fixture(t, { 'src/ui/main.js': '' })
  const scripts = { test: 'node --test', typecheck: 'tsc --noEmit', build: 'tsc', lint: 'eslint . --fix' }
  const index = async extra => {
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { ...scripts, ...extra } }))
    return scan(dir, undefined, { width: 1 })
  }
  const good = await index({})
  assert.deepEqual(good.batch, ['test', 'typecheck']); assert.deepEqual(good, await scan(dir))
  assert.deepEqual((await index({ lint: 'eslint src' })).batch, ['test', 'typecheck', 'lint'])
  for (const extra of [{ posttest: 'cleanup' }, { pretypecheck: 'generate' }, { test: 'node --test && cleanup' }, { typecheck: 'tsc' }]) {
    assert.equal((await index(extra)).batch, undefined)
  }
})

test('root-only mode detects runners without visiting descendants or reading child ignore files', async t => {
  const dir = await fixture(t, {
    'package.json': JSON.stringify({ scripts: { build: 'builder' } }), 'pnpm-lock.yaml': '', 'pyproject.toml': '',
    'tests/test_cart.py': '', 'src/.gitignore': 'x'.repeat(180), 'src/cart.js': '', 'deep/nested/model.py': '',
  })
  const shallow = new Project(dir, undefined, { rootOnly: true })
  const a = await shallow.get(), b = await scan(dir)
  assert.deepEqual(a, { files: ['package.json', 'pyproject.toml'], partial: false,
    checks: { build: 'pnpm run build', test: 'python -m pytest' } })
  assert(b.partial); assert(b.files.includes('deep/nested/model.py')); assert.deepEqual(a.checks, b.checks)
  await writeFile(path.join(dir, '.gitignore'), '/package.json\ntests/\n')
  shallow.invalidate()
  assert.deepEqual(await shallow.get(), { files: ['pyproject.toml'], checks: {}, partial: false })
})

test('a refreshed manifest reuses the path index only for identical sorted paths', async t => {
  const dir = await fixture(t, { 'cart.js': '', 'package.json': '{}' }), p = new Project(dir)
  const original = await p.get()
  assert.deepEqual(suggest(original.files, 'корзина', [], 3), ['cart.js'])
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'runner' } }))
  p.invalidate()
  const updated = await p.get()
  assert.equal(updated.files, original.files); assert.notEqual(updated, original)
  assert.deepEqual(updated.checks, { test: 'npm test' })
  await writeFile(path.join(dir, '.gitignore'), 'cart.js\n')
  await writeFile(path.join(dir, 'tax.js'), ''); p.invalidate()
  const next = await p.get()
  assert.equal(next.files.length, original.files.length); assert.notEqual(next.files, original.files)
  assert.deepEqual(suggest(next.files, 'корзина', [], 3), [])
})

test('concurrent chats share a snapshot; invalidation refreshes files and commands', async t => {
  const dir = await fixture(t, { 'main.go': '' }), project = new Project(dir)
  const a = await Promise.all(Array.from({ length: 8 }, () => project.get()))
  assert(a.every(item => item === a[0]))
  await writeFile(path.join(dir, 'go.mod'), '')
  assert.deepEqual((await project.get()).checks, {})
  project.invalidate()
  assert.deepEqual((await project.get()).checks, { test: 'go test ./...' })
})

test('all readers wait for a scan invalidated in flight, including partial scans', async t => {
  for (const partial of [false, true]) {
    const dir = await fixture(t, { 'cart.js': '', 'package.json': partial ? '{' : '{}' })
    const project = new Project(dir)
    const first = project.get(), second = project.get()
    project.invalidate()
    const [a, b, c] = await Promise.all([first, second, project.get()])
    assert.equal(a.partial, partial)
    assert.equal(a, b); assert.equal(a, c); assert.equal(a, await project.get())
    assert.deepEqual(suggest(a.files, 'cart.js', [], 3), ['cart.js'])
    await writeFile(path.join(dir, '.gitignore'), 'cart.js')
    project.invalidate()
    assert.deepEqual(suggest((await project.get()).files, 'cart.js', ['cart.js'], 3), [])
  }
})

test('content edits reuse a bounded snapshot, new paths and removals force a rescan', async t => {
  const dir = await fixture(t, { 'cart.js': 'before' })
  const project = new Project(dir), first = await project.get(), expiry = project.expires
  await writeFile(path.join(dir, 'cart.js'), 'after')
  project.invalidate(['cart.js'])
  assert.equal(await project.get(), first); assert.equal(project.expires, expiry)
  await writeFile(path.join(dir, 'new.ts'), '')
  project.invalidate(['cart.js', 'new.ts'])
  assert.deepEqual((await project.get()).files, ['cart.js', 'new.ts'])
  await rm(path.join(dir, 'cart.js')); project.invalidate()
  assert.deepEqual((await project.get()).files, ['new.ts'])
})

test('concurrent folders keep independent ignore rules and respect the directory limit', async t => {
  const dir = await fixture(t, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
    [`d${i}/.gitignore`, i % 2 ? 'keep.ts' : 'omit.ts'], [`d${i}/keep.ts`, ''], [`d${i}/omit.ts`, ''],
  ]).flat()))
  const expected = Array.from({ length: 12 }, (_, i) => `d${i}/${i % 2 ? 'omit' : 'keep'}.ts`).sort()
  assert.deepEqual((await scan(dir)).files, expected)
  await Promise.all(Array.from({ length: 390 }, (_, i) => mkdir(path.join(dir, `folder${i}`))))
  assert((await scan(dir)).partial)
})

test('literal ignore rules handle escaped spaces, leading punctuation and nested roots', async t => {
  const dir = await fixture(t, {
    '.gitignore': '\\#drafts/\n\\!notes.md\nlocal\\ data/\n', 'src/.gitignore': '/cart.js\n',
    '#drafts/cart.js': '', '!notes.md': '', 'local data/cart.js': '', 'src/cart.js': '', 'src/shop/cart.js': '',
  })
  assert.deepEqual(await scan(dir), { files: ['src/shop/cart.js'], checks: {}, partial: false })
})

test('extension rules preserve root anchoring and scope in nested ignore files', async t => {
  const dir = await fixture(t, {
    '.gitignore': '*.local.js\n**/*.tmp.ts\n/*.root.ts\n', 'src/.gitignore': '*.dev.ts\n',
    'a.local.js': '', 'a.tmp.ts': '', 'a.root.ts': '', 'src/a.local.js': '', 'src/a.tmp.ts': '',
    'src/a.root.ts': '', 'src/sub/b.dev.ts': '', 'test/a.dev.ts': '', 'test/local.js': '',
  })
  assert.deepEqual((await scan(dir)).files, ['src/a.root.ts', 'test/a.dev.ts', 'test/local.js'])
})

test('continuous invalidation bounds the rescan and leaves no stale suggestions', async t => {
  const dir = await fixture(t, { 'cart.js': '' })
  const project = new Project(dir), get = project.get.bind(project)
  let calls = 0
  project.get = retry => {
    const result = get(retry)
    if (++calls <= 3) project.invalidate()
    return result
  }
  assert.deepEqual(await project.get(), { files: [], checks: {}, partial: true })
  assert.equal(calls, 2)
  assert.deepEqual((await get()).files, ['cart.js'])
})

test('skip home, disk root and oversized trees; a cancelled scan does no further work', async t => {
  const dir = await fixture(t, { ['deep/'.repeat(9) + 'a.py']: '' })
  for (const location of [homedir(), path.parse(dir).root, dir]) assert.deepEqual(await scan(location), { files: [], checks: {}, partial: true })
  await assert.rejects(scan(dir, AbortSignal.abort()), { name: 'AbortError' })
})

test('rank exact paths, camelCase and Russian topics; unrelated repairs stay out', () => {
  const files = ['store/cartView.tsx', 'tests/cart.test.ts', 'auth/login.ts', 'src/app.ts', 'tools/login.ts']
  assert.deepEqual(suggest(files, 'Проверь корзину', ['auth/login.ts'], 2), ['store/cartView.tsx', 'tests/cart.test.ts'])
  assert.deepEqual(suggest(files, 'Поправь тесты корзины', [], 1), ['tests/cart.test.ts'])
  assert.deepEqual(suggest(files, 'Fix src\\app.ts', [], 1), ['src/app.ts'])
  assert.deepEqual(suggest(files, 'login', ['tools/login.ts'], 1), ['tools/login.ts'])
  assert.deepEqual(suggest(files, 'Помоги с настройкой', files, 6), [])
})

test('explicit source references never expand to siblings, suffixes or fuzzy matches', () => {
  const cart = 'src/checkout/cart.js', other = 'src/checkout/tax.js'
  const files = [other, 'cart.js', 'src/checkout/cart.test.js', 'old/' + cart, 'src/checkout/Cart.js', cart]
  for (const text of ['Fix src/checkout/cart.js.', 'Прочти `./src\\checkout\\cart.js:8:2`', '(src/checkout/cart.js:12)']) {
    assert.deepEqual(suggest(files, text, [other], 10), [cart])
  }
  assert.deepEqual(new Set(suggest(files, `Edit ${cart}, ${other} and ${cart}`, [], 10)), new Set([cart, other]))
  assert.deepEqual(suggest(files, 'src/checkout/missing.js', [cart], 10), [])
  assert.deepEqual(suggest(files, 'src/checkout/old-cart.js', [], 10), [])
  assert.deepEqual(suggest(['src/my shop/cart.js', cart], 'Read "src/my shop/cart.js"', [], 3), ['src/my shop/cart.js'])
})

test('a basename limits matches to that name and uses surrounding terms before recent repairs', () => {
  const cart = 'src/checkout/cart.js', old = 'old/cart.js'
  const files = [old, 'src/checkout/add-cart.js', 'tests/cart.test.js', 'src/checkout/cart.ts', cart]
  assert.deepEqual(suggest(files, 'Inspect `cart.js` in checkout', [old], 6), [cart])
  assert.deepEqual(suggest(files, 'cart.js', [old], 1), [old])
  assert.deepEqual(suggest(files, 'cart.js', [old], 0), [])
})

test('filename and topic indexes can be populated in either order without changing results', () => {
  assert.deepEqual(suggest(['@src/login.ts', 'src/login.ts'], '@src/login.ts', [], 3), ['@src/login.ts'])
  assert.deepEqual(suggest(['@login.ts', 'login.ts'], '@login.ts', [], 3), ['@login.ts'])
  const prompts = [
    ['Проверь run.js в AutoPilot', ['autopilot/run.js']], ['@src/cart.ts', ['src/cart.ts']],
    ['cart.ts', ['src/cart.ts']], ['Исправь корзину', ['src/cart.ts']],
    ['`src/cart.ts` и `autopilot/run.js`', ['src/cart.ts', 'autopilot/run.js']],
    ['прочти @run.js в Accelerator', ['accelerator/run.js']], ['@missing.ts', []],
  ]
  for (const order of [prompts, prompts.toReversed()]) {
    const files = ['accelerator/run.js', 'autopilot/run.js', 'src/cart.ts', 'secrets/cart.ts', 'src/tax.ts']
    for (const [text, expected] of order) {
      assert.deepEqual(suggest(files, text, [], 6).sort(), [...expected].sort(), text)
    }
  }
})

test('match complete topics across Russian inflections, camelCase, acronyms and separators', () => {
  const cart = 'src/checkout/cart.js'
  const files = [cart, 'src/checkout/tax.js', 'tests/cart.test.js', 'src/cart/view.js', 'src/cartoon.js',
    'auth/login.js', 'src/loginHistory.js', 'ui/HTTPServerConfig.ts', 'tools/server.js', 'tools/config.ts']
  assert.deepEqual(suggest(files, 'Исправь ошибку в корзине и запусти npm test', files.slice(1), 6), [cart])
  assert.deepEqual(suggest(files, 'Исправь корзину. Тесты не меняй.', files.slice(1), 6), [cart])
  assert.deepEqual(suggest(files, 'Fix cart, do not edit the tests', files.slice(1), 6), [cart])
  assert.deepEqual(suggest(files, 'Сбой при входе', [], 6), ['auth/login.js'])
  assert.deepEqual(suggest(files, 'Найди переход между разделами', files, 6), [])
  for (const text of ['HTTPServerConfig', 'http_server_config', 'server config']) {
    assert.deepEqual(suggest(files, text, ['tools/server.js'], 6), ['ui/HTTPServerConfig.ts'])
  }
})

test('general commands, extensions and recent paths are insufficient evidence', () => {
  const files = ['src/index.js', 'tests/run.test.ts', 'tools/fix.tsx', 'app/project.json', 'src/npm.js', 'files/file.ts']
  assert.deepEqual(suggest(files, 'Please fix the bug in this project and run npm test', files, 10), [])
  assert.deepEqual(suggest(files, 'Проверь файлы и запусти тесты', files, 10), [])
  assert.deepEqual(suggest(files, 'js ts src files', files, 10), [])
  assert.deepEqual(suggest(files, 'index.js', [], 3), ['src/index.js'])
})

test('even a raw file list and recent repairs cannot surface excluded paths', () => {
  const hidden = ['private/cart.js', 'secrets/cart.js', '.git/cart.js', '../cart.js', 'src/.env.cart.js', 'dist/cart.js', 'cart.min.js']
  const files = [...hidden, 'src/cart.js']
  assert.deepEqual(suggest(files, 'cart.js', hidden, 10), ['src/cart.js'])
  assert.deepEqual(suggest(files, 'Ошибка в корзине', hidden, 10), ['src/cart.js'])
  for (const file of hidden) assert.deepEqual(suggest(files, `Read ${file}`, hidden, 10), [])
})
