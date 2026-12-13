import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { collectNodeArtifacts } from '../../src/build/artifact.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 }))) })
async function fixture(files: Record<string, string | Uint8Array> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-snapshot-'))
  roots.push(root)
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), content)
  }
  return root
}

it('executes computed require and fs paths from a complete independent snapshot', async () => {
  const root = await fixture({
    'package.json': '{"type":"commonjs"}',
    'entry.cjs': 'const name = "helper"; module.exports = () => require("./lib/" + name + ".cjs")()',
    'lib/helper.cjs': 'module.exports = () => require("node:fs").readFileSync(require("node:path").join(__dirname, "../data", "value.txt"), "utf8")',
    'data/value.txt': 'frozen',
    'unused.cjs': 'invalid syntax never loaded!',
  })
  const snapshot = await collectNodeArtifacts(root, ['entry.cjs'], { snapshot: true })
  const staged = await fixture()
  for (const file of snapshot.files) {
    const target = join(staged, file.destinationPath)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(file.sourcePath, target)
  }
  await writeFile(join(root, 'data/value.txt'), 'changed')
  expect(createRequire(join(staged, 'package.json'))('./entry.cjs')()).toBe('frozen')
})

it('retains native and Wasm bytes, arbitrary resources, and empty directories', async () => {
  const binary = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0])
  const root = await fixture({ 'entry.cjs': 'module.exports = 1', 'native/addon.node': binary, 'engine.wasm': binary, 'manifest.json': '{}' })
  await mkdir(join(root, 'empty'))
  const snapshot = await collectNodeArtifacts(root, ['entry.cjs'], { snapshot: true })
  expect(snapshot.files.map(file => file.destinationPath)).toEqual(['engine.wasm', 'entry.cjs', 'manifest.json', 'native/addon.node'])
  expect(snapshot.directories).toContain('empty')
  const addon = snapshot.files.find(file => file.destinationPath === 'native/addon.node')!
  expect(await readFile(addon.sourcePath)).toEqual(Buffer.from(binary))
})

it('excludes framework caches, dependencies and explicitly mutable data before traversing them', async () => {
  const root = await fixture({ 'entry.cjs': 'module.exports = 1', 'data/state.db': 'live', 'events.log': 'log', 'node_modules/pkg/index.js': 'dep', '.polyroute/builds/old/entry.js': 'old', 'lib/bs/cache.ast': 'cache' })
  const options = { snapshot: true, exclude: ['data', '*.log'] }
  const snapshot = await collectNodeArtifacts(root, ['entry.cjs'], options)
  expect(snapshot.files.map(file => file.destinationPath)).toEqual(['entry.cjs'])
  await writeFile(join(root, 'data/state.db'), 'new')
  expect((await collectNodeArtifacts(root, ['entry.cjs'], options)).digest).toBe(snapshot.digest)
})

it('rejects a required entry excluded from the snapshot', async () => {
  const root = await fixture({ 'entry.cjs': 'module.exports = 1' })
  await expect(collectNodeArtifacts(root, ['entry.cjs'], { snapshot: true, exclude: ['entry.cjs'] })).rejects.toThrow(/entry.*exclud|missing.*entry/i)
})

it('stages a statically referenced native addon without parsing its binary bytes', async () => {
  const root = await fixture({ 'entry.cjs': 'module.exports = require("./addon.node")', 'addon.node': Uint8Array.from([0, 1, 2, 255]) })
  expect((await collectNodeArtifacts(root, ['entry.cjs'])).files.map(file => file.destinationPath)).toEqual(['addon.node', 'entry.cjs'])
})

it('rejects project links to external files before staging any generation', async () => {
  const outside = await fixture({ 'private.txt': 'outside' })
  const root = await fixture({ 'entry.cjs': 'module.exports = 1' })
  await symlink(outside, join(root, 'external'), 'junction')
  await expect(collectNodeArtifacts(root, ['entry.cjs'], { snapshot: true })).rejects.toThrow(/outside|escape/i)
})
