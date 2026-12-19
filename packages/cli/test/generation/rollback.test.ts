import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReloadRequest } from '@nexusmc-cn/polyroute-shared'
import { createGenerationManager, loadGeneration, readCurrentGeneration, writeCurrentGeneration } from '../../src/generation/build.js'
import type { ManagedGatewayProcess, ManagedNodeRuntime, StagedGeneration } from '../../src/generation/build.js'
import { commitGeneration, getPreviousGeneration } from '../../src/runtime/control.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const manifest = (generationId: string, nodeArtifactId: string, gatewayArtifactId = 'gateway-a') => ({
  manifestVersion: 1 as const,
  generationId,
  gatewayArtifactId,
  nodeArtifactId,
  goRegistryId: 'registry-a',
  routes: [{
    id: 'health', path: '/health', method: 'GET' as const, source: 'src/health/route.ts',
    language: 'typescript' as const, runtime: 'node' as const,
    entry: 'node/health.mjs', exportName: 'GET',
  }],
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-generation-'))
  roots.push(root)
  const buildRoot = join(root, '.polyroute', 'builds')
  const pointerPath = join(root, '.polyroute', 'current.json')
  const assetRoot = join(root, 'assets')
  await mkdir(assetRoot, { recursive: true })
  await writeFile(join(assetRoot, 'health.mjs'), 'export function GET() { return "ok" }')
  const manager = createGenerationManager({ buildRoot, pointerPath })
  const initial = await manager.stage({
    manifest: manifest('gen-a', 'node-a'),
    files: [{ sourcePath: join(assetRoot, 'health.mjs'), destinationPath: 'node/health.mjs' }],
  })
  await writeCurrentGeneration(pointerPath, 'gen-a')
  const oldNode = { generationId: 'gen-a', nodeArtifactId: 'node-a', endpoint: 'http://127.0.0.1:3011', nodeToken: 'node-token-a', process: 'node-a' }
  const gateway = { process: 'gateway-a', publicAddress: '127.0.0.1:3010' }
  const calls: string[] = []
  let routeTable = 'gen-a'
  const deps = {
    controlToken: 'control-token-a',
    getActiveNode: () => oldNode,
    getActiveGateway: () => gateway,
    startNode: async (generation: { manifest: typeof initial.manifest }) => {
      calls.push(`start-node:${generation.manifest.generationId}`)
      return {
        generationId: generation.manifest.generationId,
        nodeArtifactId: generation.manifest.nodeArtifactId,
        endpoint: 'http://127.0.0.1:3022', nodeToken: 'node-token-b', process: 'node-b',
      }
    },
    readNodeReadiness: async (node: { generationId: string; nodeArtifactId: string }) => node,
    stopNode: async (node: { generationId: string }) => { calls.push(`stop-node:${node.generationId}`) },
    drainNode: async (node: { generationId: string }) => { calls.push(`drain-node:${node.generationId}`) },
    reloadGateway: async (_gateway: typeof gateway, request: Record<string, string>, controlToken: string) => {
      calls.push(`reload:${request.generationId}:${controlToken}`)
      routeTable = request.generationId!
      return {
        ok: true as const,
        generationId: request.generationId!, gatewayArtifactId: request.gatewayArtifactId!,
        nodeArtifactId: request.nodeArtifactId!, goRegistryId: request.goRegistryId!,
      }
    },
    checkGateway: vi.fn(async (generation: { manifest: typeof initial.manifest }) => ({
      generationId: generation.manifest.generationId,
      gatewayArtifactId: generation.manifest.gatewayArtifactId,
      nodeArtifactId: generation.manifest.nodeArtifactId,
      goRegistryId: generation.manifest.goRegistryId,
    })),
    stopGateway: vi.fn(async () => undefined),
    startGateway: vi.fn(async () => gateway),
    readGatewayReadiness: vi.fn(async () => ({
      generationId: 'gen-b', gatewayArtifactId: 'gateway-a', nodeArtifactId: 'node-b', goRegistryId: 'registry-a',
    })),
    setActiveNode: vi.fn(),
    setActiveGateway: vi.fn(),
    writePointer: writeCurrentGeneration,
  }
  return { root, buildRoot, pointerPath, assetRoot, manager, initial, oldNode, gateway, calls, deps, get routeTable() { return routeTable } }
}

async function candidate(context: Awaited<ReturnType<typeof setup>>, generationId = 'gen-b', nodeArtifactId = 'node-b') {
  const sourcePath = join(context.assetRoot, 'health.mjs')
  return {
    manifest: manifest(generationId, nodeArtifactId),
    files: [{ sourcePath, destinationPath: 'node/health.mjs' }],
  }
}

describe('generation rollback transactions', () => {
  it.each([undefined,3] as const)('sends instance identity only to an advertised control protocol %s',async controlProtocol=>{
    const context=await setup(),id='b'.repeat(32)
    const deps={...context.deps,
      startNode:async(generation:Parameters<typeof context.deps.startNode>[0])=>({...await context.deps.startNode(generation),nodeInstanceId:id,gatewayControlProtocol:controlProtocol}),
      reloadGateway:async(gateway:typeof context.gateway,request:Record<string,string>,token:string)=>{
        if(controlProtocol===undefined&&Object.hasOwn(request,'nodeInstanceId'))throw new Error('legacy control rejects unknown instance fields')
        if(controlProtocol===3)expect(request.nodeInstanceId).toBe(id)
        const response=await context.deps.reloadGateway(gateway,request,token)
        return {...response,...(controlProtocol===3?{nodeInstanceId:id}:{})}
      },
    }
    expect((await context.manager.publishNodeCandidate(await candidate(context),deps)).manifest.generationId).toBe('gen-b')
  })
  it('reloads a Node-only candidate before committing the pointer and drains the old child last', async () => {
    const context = await setup()
    const result = await context.manager.publishNodeCandidate(await candidate(context), context.deps)

    expect(result.manifest.generationId).toBe('gen-b')
    expect(await readCurrentGeneration(context.pointerPath)).toBe('gen-b')
    expect(context.routeTable).toBe('gen-b')
    expect(context.calls).toEqual([
      'start-node:gen-b',
      'reload:gen-b:control-token-a',
      'drain-node:gen-a',
    ])
    expect(context.deps.checkGateway).not.toHaveBeenCalled()
    expect(context.deps.startGateway).not.toHaveBeenCalled()
  })

  it.each(['publish', 'rollback'])('reports Node cleanup errors without hiding a committed %s', async operation => {
    const context = await setup()
    const onDiagnostic = vi.fn()
    const supervisor = {
      ...context.deps, onDiagnostic,
      drainNode: async () => { throw new Error('old Node drain failed') },
    }
    const next = await candidate(context)
    if (operation === 'rollback') await context.manager.stage(next)
    const result = operation === 'publish'
      ? await context.manager.publishNodeCandidate(next, supervisor)
      : await context.manager.rollback('gen-b', supervisor)
    expect(result.manifest.generationId).toBe('gen-b')
    expect(await readCurrentGeneration(context.pointerPath)).toBe('gen-b')
    expect(context.routeTable).toBe('gen-b')
    expect(supervisor.setActiveNode).toHaveBeenCalledWith(expect.objectContaining({ generationId: 'gen-b' }))
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining('old Node drain failed'))
  })

  it('rejects Node readiness mismatch without exposing the candidate or changing the pointer', async () => {
    const context = await setup()
    context.deps.readNodeReadiness = async () => ({ generationId: 'gen-b', nodeArtifactId: 'wrong-node' })

    await expect(context.manager.publishNodeCandidate(await candidate(context), context.deps))
      .rejects.toThrow(/Node readiness/)
    expect(await readCurrentGeneration(context.pointerPath)).toBe('gen-a')
    expect(context.routeTable).toBe('gen-a')
    expect(context.calls).toContain('stop-node:gen-b')
  })

  it('keeps the prior route table and Node process when Gateway rejects reload', async () => {
    const context = await setup()
    context.deps.reloadGateway = async (_gateway, request) => {
      if (request.generationId === 'gen-b') return { ok: false, error: 'registry mismatch' }
      return {
        ok: true,
        generationId: request.generationId,
        gatewayArtifactId: request.gatewayArtifactId,
        nodeArtifactId: request.nodeArtifactId,
        goRegistryId: request.goRegistryId,
      }
    }

    await expect(context.manager.publishNodeCandidate(await candidate(context), context.deps))
      .rejects.toThrow(/registry mismatch/)
    expect(await readCurrentGeneration(context.pointerPath)).toBe('gen-a')
    expect(context.routeTable).toBe('gen-a')
    expect(context.calls).not.toContain('drain-node:gen-a')
  })

  it('reloads the prior generation when pointer commit fails after Gateway accepted the candidate', async () => {
    const context = await setup()
    context.deps.writePointer = async (path: string, id: string) => {
      if (id === 'gen-b') throw new Error('pointer disk failure')
      await writeCurrentGeneration(path, id)
    }

    await expect(context.manager.publishNodeCandidate(await candidate(context), context.deps))
      .rejects.toThrow(/pointer disk failure/)
    expect(await readCurrentGeneration(context.pointerPath)).toBe('gen-a')
    expect(context.routeTable).toBe('gen-a')
    expect(context.calls).toContain('reload:gen-a:control-token-a')
    expect(context.calls).not.toContain('drain-node:gen-a')
    expect(context.calls).toContain('stop-node:gen-b')
  })

  it('restores service from the last-good pointer after Gateway restarts before pointer commit', async () => {
    const context = await setup()
    const nodes = new Map<string, ManagedNodeRuntime>([[context.oldNode.endpoint, context.oldNode]])

    async function startGateway(generation: StagedGeneration, node: ManagedNodeRuntime, port = 0) {
      const process = { generation, node }
      const server = createServer((request, response) => {
        const route = process.generation.manifest.routes.find(({ path }) => path === request.url)
        response.writeHead(route ? 200 : 404, { Connection: 'close' })
        response.end(route ? process.node.nodeArtifactId : 'Unknown route')
      })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
      return {
        process,
        port: address.port,
        publicAddress: `127.0.0.1:${address.port}`,
        stop: () => new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve())
          server.closeAllConnections()
        }),
      }
    }

    const original = await startGateway(context.initial, context.oldNode)
    let gateway = original
    const url = `http://${original.publicAddress}/health`
    const requestRoute = async () => {
      const response = await fetch(url)
      expect(response.status).toBe(200)
      return response.text()
    }
    const supervisor = {
      ...context.deps,
      getActiveGateway: () => gateway,
      startNode: async (generation: StagedGeneration) => {
        const node = await context.deps.startNode(generation)
        nodes.set(node.endpoint, node)
        return node
      },
      stopNode: async (node: ManagedNodeRuntime) => { nodes.delete(node.endpoint) },
      reloadGateway: async (target: ManagedGatewayProcess, request: ReloadRequest) => {
        if (target.process !== gateway.process) throw new Error('Gateway control listener exited')
        const node = nodes.get(request.nodeEndpoint)
        if (!node || node.nodeToken !== request.nodeToken) return { ok: false as const, error: 'Node unavailable' }
        const generation = await loadGeneration(context.buildRoot, request.generationId)
        gateway.process.generation = generation
        gateway.process.node = node
        const { generationId, nodeArtifactId, gatewayArtifactId, goRegistryId } = generation.manifest
        return { ok: true as const, generationId, nodeArtifactId, gatewayArtifactId, goRegistryId }
      },
      writePointer: async (pointerPath: string) => {
        expect(await requestRoute()).toBe('node-b')
        await gateway.stop()
        const restartId = await readCurrentGeneration(pointerPath)
        const lastGood = await loadGeneration(context.buildRoot, restartId)
        gateway = await startGateway(lastGood, context.oldNode, original.port)
        throw new Error('Gateway restarted before pointer commit')
      },
    }

    try {
      await expect(context.manager.publishNodeCandidate(await candidate(context), supervisor))
        .rejects.toThrow(/Gateway restarted before pointer commit/)
      expect(gateway.process).not.toBe(original.process)
      expect(await readCurrentGeneration(context.pointerPath)).toBe('gen-a')
      expect(await requestRoute()).toBe('node-a')
      expect([...nodes.values()]).toEqual([context.oldNode])
      expect(context.calls).not.toContain('drain-node:gen-a')
    } finally {
      await gateway.stop()
    }
  })

  it('refuses rollback to a missing immutable generation before writing the pointer', async () => {
    const context = await setup()
    await expect(context.manager.rollback('missing-gen', context.deps)).rejects.toThrow(/generation/i)
    expect(await readCurrentGeneration(context.pointerPath)).toBe('gen-a')
    expect(context.calls).toEqual([])
  })

  it.each(['startup', 'health check', 'pointer write', 'stop after exit', 'stop while serving', 'explicit rollback', 'rollback startup', 'drain after commit'] as const)('restores the previous Gateway binary and Manifest after %s', async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), 'polyroute-gateway-rollback-'))
    roots.push(root)
    const buildRoot = join(root, '.polyroute', 'builds')
    const pointerPath = join(root, '.polyroute', 'current.json')
    const sourceRoot = join(root, 'inputs')
    await mkdir(sourceRoot, { recursive: true })
    const nodeEntry = join(sourceRoot, 'health.mjs')
    const oldBinary = join(sourceRoot, 'gateway-old')
    const nextBinary = join(sourceRoot, 'gateway-next')
    await Promise.all([
      writeFile(nodeEntry, 'export const GET = () => "ok"'),
      writeFile(oldBinary, 'gateway a'),
      writeFile(nextBinary, 'gateway b'),
    ])
    const manager = createGenerationManager({ buildRoot, pointerPath })
    const goRoute = {
      id: 'go-health', path: '/go-health', method: 'GET' as const, source: 'go/health/route.go',
      language: 'go' as const, runtime: 'go' as const, handlerKey: 'handler_1234',
    }
    const makeManifest = (generationId: string, gatewayArtifactId: string, nodeArtifactId: string) => ({
      manifestVersion: 1 as const, generationId, gatewayArtifactId, nodeArtifactId,
      goRegistryId: `registry-${generationId}`, routes: [goRoute],
    })
    const files = (binaryPath: string) => [
      { sourcePath: nodeEntry, destinationPath: 'node/health.mjs' },
      { sourcePath: binaryPath, destinationPath: 'gateway/server' },
    ]
    await manager.stage({ manifest: makeManifest('gen-a', 'gateway-a', 'node-a'), files: files(oldBinary), gatewayExecutablePath: 'gateway/server' })
    await manager.stage({ manifest: makeManifest('gen-prior', 'gateway-prior', 'node-prior'), files: files(oldBinary), gatewayExecutablePath: 'gateway/server' })
    await commitGeneration(root, 'gen-prior')
    await commitGeneration(root, 'gen-a')
    const oldNode = { generationId: 'gen-a', nodeArtifactId: 'node-a', endpoint: 'http://127.0.0.1:3301', nodeToken: 'node-token', process: 'node-a' }
    let activeNode = oldNode
    const oldGateway = { process: 'gateway-a', publicAddress: '127.0.0.1:3300' }
    let activeGateway = oldGateway
    let servingGateway: typeof oldGateway | undefined = oldGateway
    const calls: string[] = []
    const readinessIdentity = { generationId: 'gen-a', gatewayArtifactId: 'gateway-a', nodeArtifactId: 'node-a', goRegistryId: 'registry-gen-a' }
    const candidateNode = { ...activeNode, generationId: 'gen-b', endpoint: 'http://127.0.0.1:3302', process: 'node-b' }
    const supervisor = {
      controlToken: 'control-token',
      onDiagnostic: vi.fn(),
      getActiveNode: () => activeNode,
      getActiveGateway: () => activeGateway,
      startNode: vi.fn(async (generation: { manifest: { generationId: string } }) => generation.manifest.generationId === 'gen-b' ? candidateNode : oldNode),
      readNodeReadiness: vi.fn(async (node: typeof oldNode) => node),
      stopNode: vi.fn(),
      drainNode: vi.fn(async () => {
        calls.push('drain-node')
        if (scenario === 'drain after commit') throw new Error('old Node drain failed')
      }),
      reloadGateway: vi.fn(),
      checkGateway: async (generation: { manifest: ReturnType<typeof makeManifest> }) => ({
        generationId: generation.manifest.generationId, gatewayArtifactId: generation.manifest.gatewayArtifactId,
        nodeArtifactId: generation.manifest.nodeArtifactId, goRegistryId: generation.manifest.goRegistryId,
      }),
      stopGateway: async (gateway: typeof oldGateway) => {
        if (gateway !== servingGateway) return
        calls.push(`stop:${gateway.process}`)
        if (gateway === oldGateway && scenario === 'stop while serving') throw new Error('Gateway stop failed')
        servingGateway = undefined
        if (gateway === oldGateway && scenario === 'stop after exit') throw new Error('Gateway stop failed')
      },
      startGateway: async ({ generation, node, executablePath, publicAddress }: { generation: { manifest: ReturnType<typeof makeManifest> }; node: { generationId: string }; executablePath: string; publicAddress: string }) => {
        calls.push(`start:${generation.manifest.generationId}`)
        expect(node.generationId).toBe(generation.manifest.generationId)
        expect(publicAddress).toBe('127.0.0.1:3300')
        if (servingGateway) throw new Error('public address already in use')
        expect(await readFile(executablePath, 'utf8')).toBe(generation.manifest.generationId === 'gen-b' ? 'gateway b' : 'gateway a')
        if (generation.manifest.generationId === 'gen-b' && scenario === 'startup') throw new Error('candidate gateway failed to start')
        if (generation.manifest.generationId === 'gen-a' && scenario === 'rollback startup') throw new Error('rollback target failed to start')
        activeGateway = generation.manifest.generationId === 'gen-b'
          ? { process: 'gateway-b', publicAddress: '127.0.0.1:3300' }
          : { process: 'gateway-a-restored', publicAddress: '127.0.0.1:3300' }
        servingGateway = activeGateway
        return activeGateway
      },
      readGatewayReadiness: async (gateway: typeof oldGateway) => {
        if (servingGateway !== gateway) throw new Error('Gateway listener is down')
        return gateway.process === 'gateway-b'
          ? { ...readinessIdentity, generationId: 'gen-b', goRegistryId: 'registry-gen-b', gatewayArtifactId: scenario === 'health check' ? 'unexpected-gateway' : 'gateway-b' }
          : readinessIdentity
      },
      setActiveNode: vi.fn((node: typeof oldNode) => { activeNode = node }),
      setActiveGateway: vi.fn(async (gateway: typeof oldGateway) => { activeGateway = gateway }),
      writePointer: async (path: string, id: string) => {
        if (id === 'gen-b' && scenario === 'pointer write') throw new Error('candidate pointer failure')
        return commitGeneration(root, id)
      },
    }

    const publication = manager.publishGatewayCandidate({
      manifest: makeManifest('gen-b', 'gateway-b', 'node-a'), files: files(nextBinary), gatewayExecutablePath: 'gateway/server',
    }, scenario === 'startup' ? { ...supervisor, writePointer: undefined } : supervisor)
    if (scenario === 'rollback startup') {
      await publication
      await expect(manager.rollback('gen-a', supervisor)).rejects.toThrow('rollback target failed to start')
      expect(await readCurrentGeneration(pointerPath)).toBe('gen-b')
      expect(await getPreviousGeneration(root)).toBe('gen-a')
      expect(activeNode).toBe(candidateNode)
      expect((await supervisor.readGatewayReadiness(activeGateway)).generationId).toBe('gen-b')
      return
    } else if (scenario === 'drain after commit') {
      const published = await publication
      expect(published.manifest.generationId).toBe('gen-b')
      expect(await readCurrentGeneration(pointerPath)).toBe('gen-b')
      expect(await getPreviousGeneration(root)).toBe('gen-a')
      expect(activeNode).toBe(candidateNode)
      expect(supervisor.onDiagnostic).toHaveBeenCalledWith(expect.stringContaining('old Node drain failed'))
      return
    } else if (scenario === 'explicit rollback') {
      const published = await publication
      expect(published.manifest).toMatchObject(makeManifest('gen-b', 'gateway-b', 'node-a'))
      expect(await readCurrentGeneration(pointerPath)).toBe('gen-b')
      expect(activeNode).toBe(candidateNode)
      const rolledBack = await manager.rollback('gen-a', supervisor)
      expect(rolledBack.manifest).toMatchObject(makeManifest('gen-a', 'gateway-a', 'node-a'))
      expect(calls).toEqual(['stop:gateway-a', 'start:gen-b', 'drain-node', 'stop:gateway-b', 'start:gen-a', 'drain-node'])
    } else {
      const error = scenario === 'startup' ? /candidate gateway failed to start/
        : scenario === 'health check' ? /Gateway readiness/
          : scenario === 'pointer write' ? /candidate pointer failure/ : /Gateway stop failed/
      await expect(publication).rejects.toThrow(error)
      expect(calls).toEqual(scenario === 'startup'
        ? ['stop:gateway-a', 'start:gen-b', 'start:gen-a']
        : scenario === 'health check' ? ['stop:gateway-a', 'start:gen-b', 'stop:gateway-b', 'start:gen-a']
          : scenario === 'stop after exit' ? ['stop:gateway-a', 'start:gen-a']
            : scenario === 'stop while serving' ? ['stop:gateway-a'] : [])
      expect(supervisor.drainNode).not.toHaveBeenCalled()
      expect(supervisor.stopNode).toHaveBeenCalledExactlyOnceWith(candidateNode)
    }

    expect(await readCurrentGeneration(pointerPath)).toBe('gen-a')
    expect(await getPreviousGeneration(root)).toBe(scenario === 'explicit rollback' ? 'gen-b' : 'gen-prior')
    expect(activeNode).toBe(oldNode)
    expect(await supervisor.readGatewayReadiness(activeGateway)).toEqual(readinessIdentity)
    expect(activeGateway.process).toBe(scenario === 'pointer write' || scenario === 'stop while serving' ? 'gateway-a' : 'gateway-a-restored')
    expect(await readFile(join(buildRoot, 'gen-b', 'manifest.json'), 'utf8')).toContain('"gatewayArtifactId":"gateway-b"')
  })
})
