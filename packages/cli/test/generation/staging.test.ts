import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createGenerationManager, readCurrentGeneration, writeCurrentGeneration } from '../../src/generation/build.js'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})

const roots: string[] = []
afterEach(async () => {
  vi.mocked(rename).mockReset()
  vi.mocked(rename).mockImplementation((await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename)
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-stage-lock-'))
  roots.push(root)
  const buildRoot = join(root, 'builds')
  const pointerPath = join(root, 'current.json')
  const sourcePath = join(root, 'source.mjs')
  await writeFile(sourcePath, 'export const GET = () => "ok"')
  const manager = createGenerationManager({ buildRoot, pointerPath })
  await writeCurrentGeneration(pointerPath, 'old-generation')
  const candidate = {
    manifest: { manifestVersion: 1, generationId: 'new-generation', nodeArtifactId: 'node-new', gatewayArtifactId: 'gateway-old', goRegistryId: 'registry-old', routes: [] },
    files: [{ sourcePath, destinationPath: 'node/handler.mjs' }],
  }
  return { buildRoot, pointerPath, manager, candidate }
}

it('publishes a complete immutable generation after a transient directory sharing violation', async () => {
  const context = await fixture()
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('temporary directory sharing violation'), { code: 'EPERM' }))
  const staged = await context.manager.stage(context.candidate)
  expect(await readFile(join(staged.directory, 'node/handler.mjs'), 'utf8')).toContain('"ok"')
  expect(JSON.parse(await readFile(staged.manifestPath, 'utf8')).generationId).toBe('new-generation')
  expect(await readCurrentGeneration(context.pointerPath)).toBe('old-generation')
  await expect(stat(join(context.buildRoot, 'new-generation.tmp'))).rejects.toThrow()
})

it('keeps the active pointer and removes staging on a permanent publication error', async () => {
  const context = await fixture()
  const error = Object.assign(new Error('permanent disk error'), { code: 'EIO' })
  vi.mocked(rename).mockRejectedValueOnce(error)
  await expect(context.manager.stage(context.candidate)).rejects.toBe(error)
  expect(await readCurrentGeneration(context.pointerPath)).toBe('old-generation')
  await expect(stat(join(context.buildRoot, 'new-generation'))).rejects.toThrow()
  await expect(stat(join(context.buildRoot, 'new-generation.tmp'))).rejects.toThrow()
})

it('rejects snapshot bytes that changed after collection without publishing the candidate', async () => {
  const context = await fixture()
  const candidate = { ...context.candidate, files: context.candidate.files.map(file => ({ ...file, sha256: '0'.repeat(64) })) }
  await expect(context.manager.stage(candidate)).rejects.toThrow(/changed|digest/i)
  expect(await readCurrentGeneration(context.pointerPath)).toBe('old-generation')
  await expect(stat(join(context.buildRoot, 'new-generation'))).rejects.toThrow()
  await expect(stat(join(context.buildRoot, 'new-generation.tmp'))).rejects.toThrow()
})

it('bounds sharing-violation retries and leaves the previous generation serving', async () => {
  const context = await fixture()
  const error = Object.assign(new Error('persistent sharing violation'), { code: 'EPERM' })
  vi.mocked(rename).mockRejectedValue(error)
  await expect(context.manager.stage(context.candidate)).rejects.toBe(error)
  expect(await readCurrentGeneration(context.pointerPath)).toBe('old-generation')
  await expect(stat(join(context.buildRoot, 'new-generation.tmp'))).rejects.toThrow()
})
