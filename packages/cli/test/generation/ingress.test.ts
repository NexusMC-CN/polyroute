import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { createGenerationManager, loadGeneration } from '../../src/generation/build.js'
import type { GenerationSupervisor, StagedGeneration } from '../../src/generation/build.js'
import { reloadNodeGeneration } from '../../src/generation/node.js'

const manifest = { manifestVersion: 1, generationId: 'ingress-generation', gatewayArtifactId: 'go-a', nodeArtifactId: 'node-a', goRegistryId: 'registry-a', routes: [] }
it('retains and validates the independent ingress executable in immutable generation metadata', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-ingress-artifact-'));onTestFinished(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'entry');await writeFile(source, 'executable fixture')
  const manager = createGenerationManager({ buildRoot: join(root, 'builds'), pointerPath: join(root, 'current.json') })
  const staged = await manager.stage({ manifest, files: [{ sourcePath: source, destinationPath: 'ingress/entry' }], ingressExecutablePath: 'ingress/entry', ingressArtifactId: 'a'.repeat(64) })
  expect(staged.ingressArtifactId).toBe('a'.repeat(64))
  expect(await readFile(staged.ingressExecutablePath!, 'utf8')).toBe('executable fixture')
  const metadataPath = join(staged.directory, '.polyroute-generation.json')
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  await writeFile(metadataPath, JSON.stringify({ ...metadata, ingressExecutablePath: '../escape' }))
  await expect(loadGeneration(join(root, 'builds'), manifest.generationId)).rejects.toThrow(/artifact path/)
})

it('rejects an ingress identity without its executable before staging any files', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-ingress-incomplete-'));onTestFinished(() => rm(root, { recursive: true, force: true }))
  const buildRoot = join(root, 'builds')
  const manager = createGenerationManager({ buildRoot, pointerPath: join(root, 'current.json') })
  await expect(manager.stage({ manifest, files: [], ingressArtifactId: 'a'.repeat(64) })).rejects.toThrow(/Ingress/)
  await expect(stat(buildRoot)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('does not treat a different ingress implementation as a Node-only generation', async () => {
  const current = { manifest, directory: '/generation', manifestPath: '/generation/manifest.json', ingressArtifactId: 'a'.repeat(64) } as StagedGeneration
  const next = { ...current, manifest: { ...current.manifest, generationId: 'next' }, ingressArtifactId: 'b'.repeat(64) }
  const supervisor = { getActiveNode() { throw new Error('Runtime must not be touched before compatibility validation') } } as unknown as GenerationSupervisor
  await expect(reloadNodeGeneration({ current, next, supervisor, options: { buildRoot: '/builds', pointerPath: '/current.json' }, writePointer: async () => {} })).rejects.toThrow(/ingress/i)
})
