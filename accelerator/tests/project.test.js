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

test('concurrent chats share a snapshot; invalidation refreshes files and commands', async t => {
  const dir = await fixture(t, { 'main.go': '' }), project = new Project(dir)
  const a = await Promise.all(Array.from({ length: 8 }, () => project.get()))
  assert(a.every(item => item === a[0]))
  await writeFile(path.join(dir, 'go.mod'), '')
  assert.deepEqual((await project.get()).checks, {})
  project.invalidate()
  assert.deepEqual((await project.get()).checks, { test: 'go test ./...' })
})

test('skip home, disk root and oversized trees; a cancelled scan does no further work', async t => {
  const dir = await fixture(t, { ['deep/'.repeat(9) + 'a.py']: '' })
  for (const location of [homedir(), path.parse(dir).root, dir]) assert.deepEqual(await scan(location), { files: [], checks: {}, partial: true })
  await assert.rejects(scan(dir, AbortSignal.abort()), { name: 'AbortError' })
})

test('rank exact paths, camelCase and Russian topics; unrelated repairs stay out', () => {
  const files = ['store/cartView.tsx', 'tests/cart.test.ts', 'auth/login.ts', 'src/app.ts', 'tools/login.ts']
  assert.deepEqual(suggest(files, 'Проверь корзину', ['auth/login.ts'], 2), ['tests/cart.test.ts', 'store/cartView.tsx'])
  assert.deepEqual(suggest(files, 'Fix src\\app.ts', [], 1), ['src/app.ts'])
  assert.deepEqual(suggest(files, 'login', ['tools/login.ts'], 1), ['tools/login.ts'])
  assert.deepEqual(suggest(files, 'Помоги с настройкой', files, 6), [])
})
