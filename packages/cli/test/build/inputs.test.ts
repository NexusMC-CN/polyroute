import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { buildInputFingerprints } from '../../src/build/app.js'
import { createGenerationManager, loadGeneration } from '../../src/generation/build.js'
import { readConfig } from '../../src/config/index.js'
import { collectProjectSnapshot } from '../../src/build/snapshot.js'

vi.mock('@nexusmc-cn/polyroute-autoload', () => ({ scanRoutes: async () => [], toBuildDescriptors: vi.fn() }))
vi.mock('@nexusmc-cn/polyroute-go', async importOriginal => ({
  ...await importOriginal<typeof import('@nexusmc-cn/polyroute-go')>(),
  identifyGateway: async () => ({ gatewayArtifactId: 'gateway-a', goRegistryId: 'registry-a' }),
  buildGateway: vi.fn(), createGoHandlerKey: vi.fn(),
}))

const roots: string[] = []

it('excludes deployment config bytes from the immutable business snapshot and its digest', async () => {
  const { root } = await setup()
  await writeFile(join(root, 'polyroute.config.json'), '{"ingress":{"trustedProxies":[]}}')
  const before = await collectProjectSnapshot(root)
  expect(before.files.some(file => file.destinationPath === 'polyroute.config.json')).toBe(false)
  await writeFile(join(root, 'polyroute.config.json'), '{"ingress":{"trustedProxies":["127.0.0.1"]}}')
  expect((await collectProjectSnapshot(root)).digest).toBe(before.digest)
})

it.each(['json', 'js', 'mjs', 'ts'])('keeps ingress-only .%s configuration edits outside business identities', async extension => {
  const { root, generation } = await setup()
  const path = join(root, 'polyroute.config.' + extension)
  const save = (ingress: unknown, namespace = 'app') => writeFile(path, (extension === 'json' ? '' : 'export default ') + JSON.stringify({ namespace, ingress }))
  await save({ trustedProxies: [] })
  const before = await buildInputFingerprints(root, await readConfig(root), generation, 'test-go')
  await save({ trustedProxies: ['127.0.0.1/32'] })
  expect(await buildInputFingerprints(root, await readConfig(root), generation, 'test-go')).toEqual(before)
  await save({ trustedProxies: ['127.0.0.1/32'] }, 'changed')
  expect((await buildInputFingerprints(root, await readConfig(root), generation, 'test-go')).node).not.toBe(before.node)
})
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-inputs-'))
  roots.push(root)
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'lib'), { recursive: true })
  const input = 'lib/handwritten.cjs'
  await writeFile(join(root, input), 'exports.value = 1')
  await writeFile(join(root, 'src/route.js'), 'export const GET = () => 1')
  const config = await readConfig(root)
  const manager = createGenerationManager({ buildRoot: join(root, '.polyroute/builds'), pointerPath: join(root, '.polyroute/current.json') })
  const generation = await manager.stage({
    manifest: {
      manifestVersion: 1, generationId: 'gen-a', gatewayArtifactId: 'gateway-a', nodeArtifactId: 'node-a', goRegistryId: 'registry-a',
      routes: [{ id: 'health', path: '/health', method: 'GET', language: 'typescript', runtime: 'node', source: 'src/route.ts', entry: 'src/route.js', exportName: 'GET' }],
    },
    files: [{ sourcePath: join(root, 'src/route.js'), destinationPath: 'src/route.js' }],
    generatedNodeFiles: ['src/route.js'],
    nodeInputFiles: [input],
  })
  return { root, generation, fingerprint: () => buildInputFingerprints(root, config, generation, 'test-go') }
}

it.each(['js', 'mjs', 'cjs', 'mts', 'cts', 'tsx', 'resi'])('tracks handwritten .%s inputs including additions and removals', async extension => {
  const { root, fingerprint } = await setup()
  const before = await fingerprint()
  const path = join(root, 'src/helper.' + extension)
  await writeFile(path, 'first')
  const added = await fingerprint()
  await writeFile(path, 'second')
  const edited = await fingerprint()
  await rm(path)
  expect(added.node).not.toBe(before.node)
  expect(edited.node).not.toBe(added.node)
  expect((await fingerprint()).node).toBe(before.node)
  expect(edited.gateway).toBe(before.gateway)
})

it('retains compiler provenance and inputs after loading an immutable generation', async () => {
  const { root, generation } = await setup()
  const reloaded = await loadGeneration(join(root, '.polyroute/builds'), generation.manifest.generationId)
  expect(reloaded.generatedNodeFiles).toEqual(['src/route.js'])
  expect(reloaded.nodeInputFiles).toEqual(['lib/handwritten.cjs'])
})

it('tracks previously unreferenced runtime resources and computed module targets', async () => {
  const { root, fingerprint } = await setup()
  const before = await fingerprint()
  await mkdir(join(root, 'templates'))
  await writeFile(join(root, 'templates/mail.html'), 'one')
  const added = await fingerprint()
  await writeFile(join(root, 'templates/mail.html'), 'two')
  const edited = await fingerprint()
  await rm(join(root, 'templates'), { recursive: true })
  expect(new Set([before.node, added.node, edited.node]).size).toBe(3)
  expect((await fingerprint()).node).toBe(before.node)
  expect(edited.gateway).toBe(before.gateway)
})

it('tracks empty directory additions and removals for runtime readdir and stat', async () => {
  const { root, fingerprint } = await setup()
  const before = await fingerprint()
  await mkdir(join(root, 'runtime-empty'))
  expect((await fingerprint()).node).not.toBe(before.node)
  await rm(join(root, 'runtime-empty'), { recursive: true })
  expect((await fingerprint()).node).toBe(before.node)
})

it('distinguishes parsed configuration from bytes edited after it was loaded', async () => {
  const { root, generation } = await setup()
  await writeFile(join(root, 'new.mjs'), 'export default async function() {}')
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ plugins: [{ name: 'changed', module: './new.mjs', options: { value: 1 } }] }))
  const oldConfig = await readConfig(root)
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ plugins: [{ name: 'changed', module: './new.mjs', options: { value: 2 } }] }))
  const stale = await buildInputFingerprints(root, oldConfig, generation, 'test-go')
  const fresh = await buildInputFingerprints(root, await readConfig(root), generation, 'test-go')
  expect(fresh.node).not.toBe(stale.node)
})

it('ignores generated JS contents and does not parse broken generated imports during polling', async () => {
  const { root, fingerprint } = await setup()
  const before = await fingerprint()
  await writeFile(join(root, 'src/route.js'), 'import "./missing.js"; invalid emitted output')
  expect(await fingerprint()).toEqual(before)
})

it('tracks recorded dependency JS and detects deletion and repair', async () => {
  const { root, fingerprint } = await setup()
  const path = join(root, 'lib/handwritten.cjs')
  const before = await fingerprint()
  await writeFile(path, 'exports.value = 2')
  const edited = await fingerprint()
  await rm(path)
  const missing = await fingerprint()
  await writeFile(path, 'exports.value = 3')
  const repaired = await fingerprint()
  expect(new Set([before.node, edited.node, missing.node, repaired.node]).size).toBe(4)
})

it.each(['dist', 'lib', 'build'])('does not mistake handwritten JS under %s for compiler output', async directory => {
  const { root, fingerprint } = await setup()
  await mkdir(join(root, directory), { recursive: true })
  const before = await fingerprint()
  await writeFile(join(root, directory, 'user-module.mjs'), 'export const value = 1')
  expect((await fingerprint()).node).not.toBe(before.node)
})

it('detects deletion and restoration of non-code dependency resources', async () => {
  const { root, generation } = await setup()
  const path = 'lib/schema.json'
  await writeFile(join(root, path), '{"value":1}')
  const config = await readConfig(root)
  const tracked = { ...generation, nodeInputFiles: [...generation.nodeInputFiles!, path] }
  const fingerprint = () => buildInputFingerprints(root, config, tracked, 'test-go')
  const original = await fingerprint()
  await rm(join(root, path))
  const missing = await fingerprint()
  await writeFile(join(root, path), '{"value":2}')
  const restored = await fingerprint()
  expect(new Set([original.node, missing.node, restored.node]).size).toBe(3)
})

it('tracks plugin include trees as Node inputs without changing the Gateway fingerprint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-plugin-assets-'))
  roots.push(root)
  await mkdir(join(root, 'public'), { recursive: true })
  await writeFile(join(root, 'public/index.html'), '<main>one</main>')
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({
    plugins: [{
      name: 'static',
      module: 'application-assets',
      options: { root: 'public', prefix: '/assets/' },
      routes: [{ id: 'assets', path: '/assets/*', methods: ['GET'] }],
      includes: { root: 'public' },
    }],
  }))
  const config = await readConfig(root)
  const manager = createGenerationManager({ buildRoot: join(root, '.polyroute/builds'), pointerPath: join(root, '.polyroute/current.json') })
  const generation = await manager.stage({
    manifest: {
      manifestVersion: 1, generationId: 'gen-plugin-assets', gatewayArtifactId: 'gateway-a',
      nodeArtifactId: 'node-a', goRegistryId: 'registry-a', routes: [],
    },
    files: [],
  })
  const fingerprint = () => buildInputFingerprints(root, config, generation, 'test-go')
  const initial = await fingerprint()
  await writeFile(join(root, 'public/index.html'), '<main>two</main>')
  const edited = await fingerprint()
  await writeFile(join(root, 'public/site.css'), 'body{color:red}')
  const added = await fingerprint()

  expect(edited.node).not.toBe(initial.node)
  expect(added.node).not.toBe(edited.node)
  expect(added.gateway).toBe(initial.gateway)
})
