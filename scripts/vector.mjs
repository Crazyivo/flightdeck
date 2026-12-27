import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Desktop loads the server directly from the extracted folder, without npm.
const root = fileURLToPath(new URL('../', import.meta.url))
const out = join(root, 'dist', 'vector')
await mkdir(out, { recursive: true })
const { metafile } = await build({
  absWorkingDir: root, entryPoints: ['vector/src/plugin.ts'], outfile: join(out, 'server.js'),
  platform: 'node', target: 'node22', format: 'esm', bundle: true, minify: true,
  legalComments: 'inline', metafile: true,
})
const deps = new Set(Object.keys(metafile.inputs)
  .map(file => file.match(/.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean))
const notices = await Promise.all([...deps].sort().map(async dir => {
  const { name, version } = JSON.parse(await readFile(join(root, dir, 'package.json'), 'utf8'))
  return `${name} ${version}\n${await readFile(join(root, dir, 'LICENSE'), 'utf8')}`
}))
await writeFile(join(out, 'THIRD_PARTY.txt'), notices.join('\n\n'))
