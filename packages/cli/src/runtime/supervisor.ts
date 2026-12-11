import { fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CONTROL_TOKEN_HEADER, GATEWAY_READY_PATH, NODE_PROBE_HEADER, NODE_READY_PATH, NODE_TOKEN_HEADER, RELOAD_PATH,
  parseGatewayReadiness, parseNodeReadiness, parseReloadResponse,
} from '@nexusmc/polyroute-shared'
import type {
  GatewayIdentity, GenerationSupervisor, ManagedGatewayProcess, ManagedNodeRuntime, StagedGeneration,
} from '../generation/build.js'

interface NodeProcess extends ManagedNodeRuntime {
  process: ChildProcess
}

interface GatewayProcess extends ManagedGatewayProcess {
  process: ChildProcess
  controlAddress: string
}

export interface SupervisorStatus extends GatewayIdentity {
  publicAddress: string
  gatewayPid: number
  nodePid: number
}

export function createToken(): string {
  return randomBytes(32).toString('base64url')
}

function waitStartup<T>(child: ChildProcess, readiness: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => fail(new Error(label + ' did not become ready')), 20_000)
    function cleanup() {
      clearTimeout(timeout)
      child.off('exit', exited)
      child.off('error', fail)
    }
    function fail(error: unknown) {
      cleanup()
      reject(error)
    }
    function exited(code: number | null, signal: string | null) {
      fail(new Error(label + ' exited before readiness (' + (signal ?? code) + ')'))
    }
    child.once('exit', exited)
    child.once('error', fail)
    readiness.then((value) => { cleanup(); resolve(value) }, fail)
  })
}

async function stop(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, 'exit')
  if (child.connected) child.disconnect()
  else child.kill()
  const timeout = setTimeout(() => child.kill('SIGKILL'), 3_000)
  try {
    await exit
  } finally {
    clearTimeout(timeout)
  }
}

function parseOrigin(value: unknown): string {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value)) {
    throw new Error('Node Runtime returned an invalid listener address')
  }
  return value
}

async function requestJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000), redirect: 'error' })
  if (!response.ok) throw new Error('Runtime control request failed with HTTP ' + response.status + ': ' + await response.text())
  return response.json()
}

function generationIdentity({ manifest }: StagedGeneration): GatewayIdentity {
  return {
    generationId: manifest.generationId,
    gatewayArtifactId: manifest.gatewayArtifactId,
    goRegistryId: manifest.goRegistryId,
    nodeArtifactId: manifest.nodeArtifactId,
  }
}

export function assertGenerationIdentity(actual: GatewayIdentity, generation: StagedGeneration) {
  const expected = generationIdentity(generation)
  for (const key of Object.keys(expected) as (keyof GatewayIdentity)[]) {
    if (actual[key] !== expected[key]) throw new Error('Gateway identity mismatch for ' + key)
  }
}

export function createSupervisor(root: string, buildRoot: string, onDiagnostic: (message: string) => void) {
  const controlToken = createToken()
  const children = new Set<ChildProcess>()
  let activeNode: NodeProcess | undefined
  let activeGateway: GatewayProcess | undefined

  function track(child: ChildProcess) {
    children.add(child)
    child.once('exit', () => children.delete(child))
    child.on('error', (error) => { children.delete(child); onDiagnostic(error.message) })
    if (child.stderr) child.stderr.on('data', (data: Buffer) => onDiagnostic(data.toString('utf8').trimEnd()))
  }

  function launchGateway({ gatewayExecutablePath, manifestPath }: StagedGeneration, node: ManagedNodeRuntime, address: string, check = false) {
    if (!gatewayExecutablePath) throw new Error('Generation has no Gateway executable')
    const flags = [
      '--manifest', manifestPath,
      '--build-root', buildRoot,
      '--public-addr', address,
      '--control-addr', '127.0.0.1:0',
      '--control-token', controlToken,
      '--node-endpoint', node.endpoint,
      '--node-token', node.nodeToken,
    ]
    if (check) flags.push('--check')
    const child = spawn(gatewayExecutablePath, flags, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    track(child)
    const lines = createInterface({ input: child.stdout! })
    const startup = waitStartup(child, once(lines, 'line').then(([line]) => JSON.parse(line) as Record<string, unknown>), 'Go Gateway')
    lines.on('line', (line) => { if (!line.trimStart().startsWith('{')) onDiagnostic(line) })
    return { child, startup }
  }

  const supervisor = {
    controlToken,
    onDiagnostic,
    getActiveNode() {
      if (!activeNode) throw new Error('No active Node Runtime')
      return activeNode
    },
    getActiveGateway() {
      if (!activeGateway) throw new Error('No active Gateway')
      return activeGateway
    },
    async startNode(generation) {
      const nodeToken = createToken()
      const child = fork(fileURLToPath(new URL('./node.js', import.meta.url)), [generation.manifestPath, generation.manifest.nodeArtifactId, join(generation.directory, 'node', 'plugins.json')], {
        cwd: root, env: { ...process.env, POLYROUTE_NODE_TOKEN: nodeToken }, execArgv: [], silent: true,
      })
      track(child)
      child.stdout?.on('data', (data: Buffer) => onDiagnostic(data.toString('utf8').trimEnd()))
      try {
        const [{ endpoint }] = await waitStartup(child, once(child, 'message') as Promise<[{ endpoint: unknown }]>, 'Node Runtime')
        return { ...generationIdentity(generation), endpoint: parseOrigin(endpoint), nodeToken, process: child }
      } catch (error) {
        await stop(child)
        throw error
      }
    },
    async readNodeReadiness(node) {
      return parseNodeReadiness(await requestJson(node.endpoint + NODE_READY_PATH, {
        headers: { [NODE_TOKEN_HEADER]: node.nodeToken, [NODE_PROBE_HEADER]: '1' },
      }))
    },
    stopNode(node) {
      return stop(node.process as ChildProcess)
    },
    drainNode(node) {
      return stop(node.process as ChildProcess)
    },
    async reloadGateway(gateway, request, token) {
      return parseReloadResponse(await requestJson('http://' + (gateway as GatewayProcess).controlAddress + RELOAD_PATH, {
        method: 'POST',
        headers: { [CONTROL_TOKEN_HEADER]: token, 'content-type': 'application/json' },
        body: JSON.stringify(request),
      }))
    },
    async checkGateway(generation, node) {
      const { child, startup } = launchGateway(generation, node, '127.0.0.1:0', true)
      try {
        const readiness = parseGatewayReadiness(await startup)
        if (child.exitCode === null) await once(child, 'exit')
        if (child.exitCode !== 0) throw new Error('Go Gateway validation exited unsuccessfully')
        return readiness
      } finally {
        await stop(child)
      }
    },
    stopGateway(gateway) {
      return stop(gateway.process as ChildProcess)
    },
    async startGateway({ generation, node, publicAddress }) {
      const { child, startup } = launchGateway(generation, node, publicAddress)
      try {
        const ready = await startup
        assertGenerationIdentity(parseGatewayReadiness(ready), generation)
        if (typeof ready.publicAddress !== 'string' || typeof ready.controlAddress !== 'string'
          || !/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(ready.controlAddress)) {
          throw new Error('Go Gateway returned invalid listener addresses')
        }
        return { process: child, publicAddress: ready.publicAddress, controlAddress: ready.controlAddress }
      } catch (error) {
        await stop(child)
        throw error
      }
    },
    async readGatewayReadiness(gateway) {
      return parseGatewayReadiness(await requestJson('http://' + (gateway as GatewayProcess).controlAddress + GATEWAY_READY_PATH, {
        headers: { [CONTROL_TOKEN_HEADER]: controlToken },
      }))
    },
    setActiveNode(node) {
      activeNode = node as NodeProcess
    },
    setActiveGateway(gateway) {
      activeGateway = gateway as GatewayProcess
    },
  } satisfies GenerationSupervisor

  return {
    supervisor,
    async recoverGateway(generation: StagedGeneration): Promise<boolean> {
      const gateway = supervisor.getActiveGateway()
      if (gateway.process.exitCode === null && gateway.process.signalCode === null) return false
      const executablePath = generation.gatewayExecutablePath
      if (!executablePath) throw new Error('Generation has no Gateway executable')
      const node = supervisor.getActiveNode()
      if (node.process.exitCode !== null || node.process.signalCode !== null) {
        await this.activate(generation, gateway.publicAddress)
        return true
      }
      const recovered = await supervisor.startGateway({ generation, executablePath, node, publicAddress: gateway.publicAddress })
      try {
        assertGenerationIdentity(await supervisor.readGatewayReadiness(recovered), generation)
      } catch (error) {
        await supervisor.stopGateway(recovered)
        throw error
      }
      supervisor.setActiveGateway(recovered)
      return true
    },
    async activate(generation: StagedGeneration, address: string) {
      const executablePath = generation.gatewayExecutablePath
      if (!executablePath) throw new Error('Generation has no Gateway executable')
      const node = await supervisor.startNode(generation)
      try {
        const gateway = await supervisor.startGateway({ generation, executablePath, node, publicAddress: address })
        try {
          assertGenerationIdentity(await supervisor.readGatewayReadiness(gateway), generation)
        } catch (error) {
          await supervisor.stopGateway(gateway)
          throw error
        }
        supervisor.setActiveNode(node)
        supervisor.setActiveGateway(gateway)
      } catch (error) {
        await supervisor.stopNode(node)
        throw error
      }
    },
    async validate(generation: StagedGeneration) {
      const node = await supervisor.startNode(generation)
      try {
        const identity = await supervisor.readNodeReadiness(node)
        if (identity.generationId !== node.generationId || identity.nodeArtifactId !== node.nodeArtifactId) {
          throw new Error('Node readiness does not match the candidate Manifest')
        }
        assertGenerationIdentity(await supervisor.checkGateway(generation, node), generation)
      } finally {
        await supervisor.stopNode(node)
      }
    },
    status(generation: StagedGeneration): SupervisorStatus {
      const gateway = supervisor.getActiveGateway()
      return {
        ...generationIdentity(generation),
        publicAddress: gateway.publicAddress,
        gatewayPid: gateway.process.pid!,
        nodePid: supervisor.getActiveNode().process.pid!,
      }
    },
    async close() {
      await Promise.all([...children].map(stop))
    },
  }
}
