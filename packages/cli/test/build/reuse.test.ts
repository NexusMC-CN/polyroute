import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createGenerationManager, loadGeneration, writeCurrentGeneration } from '../../src/generation/build.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

it('reuses the Gateway artifact IDs for Node changes and never enters the Go build/restart path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-artifact-reuse-'))
  roots.push(root)
  const sourceRoot = join(root, 'inputs')
  await mkdir(sourceRoot, { recursive: true })
  const nodeEntry = join(sourceRoot, 'route.mjs')
  await writeFile(nodeEntry, 'export function GET() { return "changed" }')
  const buildRoot = join(root, '.polyroute', 'builds')
  const pointerPath = join(root, '.polyroute', 'current.json')
  const manager = createGenerationManager({ buildRoot, pointerPath })
  const firstManifest = {
    manifestVersion: 1 as const, generationId: 'gen-a', gatewayArtifactId: 'gateway-a',
    nodeArtifactId: 'node-a', goRegistryId: 'registry-a', routes: [],
  }
  const gatewayBinary = join(sourceRoot, 'gateway')
  await writeFile(gatewayBinary, 'gateway artifact a')
  await manager.stage({
    manifest: firstManifest,
    files: [{ sourcePath: gatewayBinary, destinationPath: 'gateway/server' }],
    gatewayExecutablePath: 'gateway/server',
  })
  await writeCurrentGeneration(pointerPath, 'gen-a')
  const reload = vi.fn(async (_gateway: unknown, request: Record<string, string>) => ({
    ok: true as const, generationId: request.generationId!, gatewayArtifactId: request.gatewayArtifactId!,
    nodeArtifactId: request.nodeArtifactId!, goRegistryId: request.goRegistryId!,
  }))
  const compileGo = vi.fn()
  const startGateway = vi.fn()
  const activeNode = { generationId: 'gen-a', nodeArtifactId: 'node-a', endpoint: 'http://127.0.0.1:4001', nodeToken: 'old-node-token' }
  const nextManifest = {
    ...firstManifest, generationId: 'gen-b', nodeArtifactId: 'node-b',
    routes: [{
      id: 'health', path: '/health', method: 'GET' as const, source: 'src/route.ts',
      language: 'typescript' as const, runtime: 'node' as const, entry: 'node/route.mjs', exportName: 'GET',
    }],
  }

  await manager.publishNodeCandidate({
    directories: ['node/empty'],
    manifest: nextManifest,
    files: [{ sourcePath: nodeEntry, destinationPath: 'node/route.mjs' }],
  }, {
    controlToken: 'separate-control-token',
    getActiveNode: () => activeNode,
    getActiveGateway: () => ({ process: 'gateway', publicAddress: '127.0.0.1:4000' }),
    startNode: async () => ({ ...activeNode, generationId: 'gen-b', nodeArtifactId: 'node-b', endpoint: 'http://127.0.0.1:4002', nodeToken: 'new-node-token' }),
    readNodeReadiness: async (node: { generationId: string; nodeArtifactId: string }) => node,
    stopNode: vi.fn(),
    drainNode: vi.fn(),
    reloadGateway: reload,
    checkGateway: compileGo,
    stopGateway: vi.fn(),
    startGateway,
    readGatewayReadiness: vi.fn(),
    setActiveNode: vi.fn(),
    setActiveGateway: vi.fn(),
  })

  expect(reload).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    generationId: 'gen-b', gatewayArtifactId: 'gateway-a', goRegistryId: 'registry-a', nodeArtifactId: 'node-b',
    nodeEndpoint: 'http://127.0.0.1:4002', nodeToken: 'new-node-token',
  }), 'separate-control-token')
  expect(compileGo).not.toHaveBeenCalled()
  expect(startGateway).not.toHaveBeenCalled()
  const restarted = await loadGeneration(buildRoot, 'gen-b')
  expect((await stat(join(restarted.directory, 'node/empty'))).isDirectory()).toBe(true)
  expect(restarted.gatewayExecutablePath).toBe(join(buildRoot, 'gen-b', 'gateway', 'server'))
  expect(await readFile(restarted.gatewayExecutablePath!, 'utf8')).toBe('gateway artifact a')
})
