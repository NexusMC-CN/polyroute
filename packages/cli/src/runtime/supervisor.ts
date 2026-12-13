import { fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { freezeNodeRouteCatalog, type FrozenNodeCatalog } from '@nexusmc/polyroute-core'
import { fileURLToPath } from 'node:url'
import {
  CONTROL_TOKEN_HEADER, GATEWAY_READY_PATH, NODE_PROBE_HEADER, NODE_READY_PATH, NODE_TOKEN_HEADER, RELOAD_PATH,
  parseGatewayReadiness, parseNodeReadiness, parseReloadResponse,
  ACTIVATE_PATH, parseActivationRequest, parseGatewayStartup, parseNodeStartup, type IpcBridgeConnection,
} from '@nexusmc/polyroute-shared'
import type {
  GatewayIdentity, GenerationSupervisor, ManagedGatewayProcess, ManagedNodeRuntime, StagedGeneration,
} from '../generation/build.js'
import { launchIngress, switchIngress, type IngressProcess } from './ingress.js'

interface NodeProcess extends ManagedNodeRuntime {
  process: ChildProcess
  gateway: GatewayProcess
  catalog?: FrozenNodeCatalog
}

interface GatewayProcess extends ManagedGatewayProcess {
  process: ChildProcess
  controlAddress: string
  gatewayArtifactId: string
  bridge?: IpcBridgeConnection
  ingressToken?: string
  backendAddress?: string
  identity: GatewayIdentity
}

export interface BridgeRebindGateway { gatewayArtifactId: string; bridge?: IpcBridgeConnection }
export interface BridgeRebindNode { process: ChildProcess; gateway: BridgeRebindGateway }

export interface SupervisorStatus extends GatewayIdentity {
  publicAddress: string
  gatewayPid: number
  nodePid: number
  ingressPid?: number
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

export async function updateNodeBridgeConnection(node: BridgeRebindNode, gateway: BridgeRebindGateway): Promise<void> {
  const requestId = createToken()
  let listener: (message: unknown) => void = () => {}
  const acknowledged = new Promise<void>((resolve, reject) => {
    listener = (message: unknown) => {
      const value = message as { type?: string; requestId?: string; ok?: boolean } | null
      if (value?.type === 'polyroute:bridge-updated' && value.requestId === requestId) {
        if (value.ok === true) resolve()
        else reject(new Error('Node rejected replacement Go bridge connection'))
      }
    }
    node.process.on('message', listener)
    node.process.send({ type: 'polyroute:bridge', requestId, bridge: gateway.bridge ?? null }, error => { if (error) reject(error) })
  })
  try { await waitStartup(node.process, acknowledged, 'Node bridge reconnection'); node.gateway = gateway }
  finally { node.process.off('message', listener) }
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
  const gateways = new Map<ChildProcess, GatewayProcess>()
  const retainedGatewayCandidates = new Set<NodeProcess>()
  let activeNode: NodeProcess | undefined
  let activeGateway: GatewayProcess | undefined
  let activeIngress: IngressProcess | undefined

  function track(child: ChildProcess) {
    children.add(child)
    child.once('exit', () => { children.delete(child); gateways.delete(child) })
    child.on('error', (error) => { children.delete(child); onDiagnostic(error.message) })
    if (child.stderr) child.stderr.on('data', (data: Buffer) => onDiagnostic(data.toString('utf8').trimEnd()))
  }

  function launchGateway({ gatewayExecutablePath, manifestPath, ingressExecutablePath }: StagedGeneration, node: ManagedNodeRuntime | undefined, address: string, check = false, bootstrap = false) {
    if (!gatewayExecutablePath) throw new Error('Generation has no Gateway executable')
    const flags = [
      '--manifest', manifestPath,
      '--build-root', bootstrap ? dirname(dirname(manifestPath)) : buildRoot,
      '--public-addr', address,
      '--control-addr', '127.0.0.1:0',
      '--control-token', controlToken,
      '--node-endpoint', node?.endpoint ?? 'http://127.0.0.1:1',
      '--node-token', node?.nodeToken ?? createToken(),
    ]
    if (check) flags.push('--check')
    if (bootstrap) flags.push('--bootstrap')
    const bridgeToken = createToken()
    const ingressToken = ingressExecutablePath ? createToken() : ''
    const child = spawn(gatewayExecutablePath, flags, { cwd: root, env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: bridgeToken, POLYROUTE_INGRESS_TOKEN: ingressToken }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    track(child)
    const lines = createInterface({ input: child.stdout! })
    const startup = waitStartup(child, once(lines, 'line').then(([line]) => JSON.parse(line) as Record<string, unknown>), 'Go Gateway')
    lines.on('line', (line) => { if (!line.trimStart().startsWith('{')) onDiagnostic(line) })
    return { child, startup, bridgeToken, ingressToken }
  }

  const alive = (gateway: GatewayProcess | undefined): gateway is GatewayProcess => Boolean(gateway && gateway.process.exitCode === null && gateway.process.signalCode === null)

  async function prepareGateway(generation: StagedGeneration): Promise<GatewayProcess> {
    const { child, startup, bridgeToken, ingressToken } = launchGateway(generation, undefined, '127.0.0.1:0', false, true)
    try {
      const ready = parseGatewayStartup(await startup, bridgeToken)
      assertGenerationIdentity(ready, generation)
      if (ready.publicAddress !== '') throw new Error('Candidate Gateway opened a public listener before activation')
      const gateway = { process: child, publicAddress: '', controlAddress: ready.controlAddress, gatewayArtifactId: ready.gatewayArtifactId, bridge: ready.bridge, ingressToken, identity: generationIdentity(generation) }
      gateways.set(child, gateway)
      return gateway
    } catch (error) { await stop(child); throw error }
  }

  async function stopGateway(gateway: Pick<GatewayProcess, 'process' | 'controlAddress'>, token = controlToken) {
    const child = gateway.process
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (!gateway.controlAddress) return stop(child)
    const exited = once(child, 'exit')
    const timeout = setTimeout(() => child.kill('SIGKILL'), 3_000)
    try {
      try {
        const response = await fetch('http://' + gateway.controlAddress + '/__polyroute/control/shutdown', {
          method: 'POST', headers: { [CONTROL_TOKEN_HEADER]: token },
          signal: AbortSignal.timeout(500), redirect: 'error',
        })
        await response.text()
        if (!response.ok) child.kill()
      } catch {
        // Old generations may predate graceful control, or already be unhealthy.
        child.kill()
      }
      await exited
    } finally {
      clearTimeout(timeout)
    }
  }

  function ingressTarget(gateway: GatewayProcess) {
    if (!gateway.backendAddress || !gateway.ingressToken) throw new Error('Gateway is missing authenticated ingress target')
    return { ...gateway.identity, endpoint: 'http://' + gateway.backendAddress, token: gateway.ingressToken }
  }

  async function publishIngress(generation: StagedGeneration, gateway: GatewayProcess, address: string) {
    if (!generation.ingressExecutablePath || !generation.ingressArtifactId) throw new Error('Generation has no ingress artifact')
    if (activeIngress && activeIngress.process.exitCode === null && activeIngress.process.signalCode === null) {
      if (activeIngress.artifactId !== generation.ingressArtifactId) throw new Error('Ingress implementation changed; restart the application to upgrade the public entry')
      await switchIngress(activeIngress, ingressTarget(gateway))
    } else {
      activeIngress = await launchIngress(generation.ingressExecutablePath, generation.ingressArtifactId, address, ingressTarget(gateway), createToken(), onDiagnostic)
      track(activeIngress.process)
    }
    gateway.publicAddress = activeIngress.publicAddress
  }

  async function stopNode(node: ManagedNodeRuntime) {
    await stop(node.process as ChildProcess)
    const gateway = (node as NodeProcess).gateway
    if (gateway && gateway.process !== activeGateway?.process) await stopGateway(gateway)
  }

  async function recoverRetainedCandidates() {
    if (retainedGatewayCandidates.size === 0) return false
    // Recheck the actual private Runtime before releasing a possibly selected
    // candidate. Failure blocks this tick before it can prepare another build.
    await supervisor.restoreGatewayRoute(supervisor.getActiveGateway())
    for (const node of retainedGatewayCandidates) {
      await stopGateway(node.gateway)
      await stopNode(node)
      retainedGatewayCandidates.delete(node)
    }
    return true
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
    async startNode(generation: StagedGeneration, discover = false) {
      const nodeToken = createToken()
      const gateway = alive(activeGateway) && activeGateway.gatewayArtifactId === generation.manifest.gatewayArtifactId
        ? activeGateway : await prepareGateway(generation)
      const child = fork(fileURLToPath(new URL('./node.js', import.meta.url)), [generation.manifestPath, generation.manifest.nodeArtifactId, join(generation.directory, 'node', 'plugins.json')], {
        cwd: root, env: { ...process.env, POLYROUTE_NODE_TOKEN: nodeToken }, execArgv: [], silent: true,
      })
      track(child)
      child.stdout?.on('data', (data: Buffer) => onDiagnostic(data.toString('utf8').trimEnd()))
      let listener: (message: unknown) => void = () => {}
      try {
        const readiness = new Promise<{ endpoint: unknown; catalog?: unknown }>((resolve, reject) => {
          listener = message => {
            const value = message as { type?: string; endpoint?: unknown; catalog?: unknown } | null
            if (value?.type === 'polyroute:boot') child.send({ type: 'polyroute:launch', bridge: gateway.bridge ?? null, routeMode: discover ? 'discover' : 'strict' }, error => { if (error) reject(error) })
            else if (value?.type === 'polyroute:ready') {
              try {
                const ready = parseNodeStartup(value)
                if (ready.generationId !== generation.manifest.generationId || ready.nodeArtifactId !== generation.manifest.nodeArtifactId) throw new Error('Node startup identity does not match candidate inputs')
                resolve({ endpoint: ready.endpoint, catalog: ready.catalog })
              } catch (error) { reject(error) }
            }
            else reject(new Error('Invalid Node Runtime startup message'))
          }
          child.on('message', listener)
        })
        const { endpoint, catalog } = await waitStartup(child, readiness, 'Node Runtime')
        return { ...generationIdentity(generation), endpoint: parseOrigin(endpoint), nodeToken, process: child, gateway,
          ...(discover ? { catalog: freezeNodeRouteCatalog(catalog) } : {}) }
      } catch (error) {
        await stop(child)
        if (gateway.process !== activeGateway?.process) await stopGateway(gateway)
        throw error
      } finally { child.off('message', listener) }
    },
    async readNodeReadiness(node) {
      return parseNodeReadiness(await requestJson(node.endpoint + NODE_READY_PATH, {
        headers: { [NODE_TOKEN_HEADER]: node.nodeToken, [NODE_PROBE_HEADER]: '1' },
      }))
    },
    stopNode,
    drainNode: stopNode,
    async reloadGateway(gateway, request, token) {
      const response = parseReloadResponse(await requestJson('http://' + (gateway as GatewayProcess).controlAddress + RELOAD_PATH, {
        method: 'POST',
        headers: { [CONTROL_TOKEN_HEADER]: token, 'content-type': 'application/json' },
        body: JSON.stringify(request),
      }))
      if (response.ok) {
        const managed = gateway as GatewayProcess
        managed.identity = { generationId: response.generationId, gatewayArtifactId: response.gatewayArtifactId, nodeArtifactId: response.nodeArtifactId, goRegistryId: response.goRegistryId }
        if (managed.backendAddress && activeIngress) await switchIngress(activeIngress, ingressTarget(managed))
      }
      return response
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
      return stopGateway(gateway as GatewayProcess)
    },
    async startGateway({ generation, node, publicAddress }) {
      const managedNode = node as NodeProcess
      let gateway = managedNode.gateway
      if (!alive(gateway) || gateway.publicAddress !== '') {
        gateway = await prepareGateway(generation)
        try { await updateNodeBridgeConnection(managedNode, gateway) }
        catch (error) { await stopGateway(gateway); throw error }
      }
      try {
        if (!generation.ingressExecutablePath && activeIngress) { await stopGateway(activeIngress, activeIngress.controlToken); activeIngress = undefined }
        const request = parseActivationRequest({ ...generationIdentity(generation), manifestPath: generation.manifest.generationId + '/manifest.json',
          nodeEndpoint: node.endpoint, nodeToken: node.nodeToken, publicAddress: generation.ingressExecutablePath ? '127.0.0.1:0' : publicAddress })
        const ready = parseGatewayStartup(await requestJson('http://' + gateway.controlAddress + ACTIVATE_PATH, {
          method: 'POST', headers: { [CONTROL_TOKEN_HEADER]: controlToken, 'content-type': 'application/json' }, body: JSON.stringify(request),
        }), gateway.bridge?.token ?? '')
        assertGenerationIdentity(ready, generation)
        if (!ready.publicAddress) throw new Error('Gateway activation did not bind a public listener')
        gateway.identity = generationIdentity(generation)
        if (generation.ingressExecutablePath) {
          gateway.backendAddress = ready.publicAddress
          await publishIngress(generation, gateway, publicAddress)
        } else gateway.publicAddress = ready.publicAddress
        return gateway
      } catch (error) {
        // A lost acknowledgement can mean ingress already selected this Runtime.
        // Restore the healthy old target before draining the uncertain candidate.
        if (generation.ingressExecutablePath && activeIngress && alive(activeGateway)
          && activeGateway.process !== gateway.process && activeGateway.backendAddress) {
          try { await switchIngress(activeIngress, ingressTarget(activeGateway)) }
          catch (restoreError) { throw new AggregateError([error, restoreError], 'Ingress publication failed and target restoration could not be confirmed') }
        }
        await stopGateway(gateway)
        throw error
      }
    },
    async readGatewayReadiness(gateway) {
      return parseGatewayReadiness(await requestJson('http://' + (gateway as GatewayProcess).controlAddress + GATEWAY_READY_PATH, {
        headers: { [CONTROL_TOKEN_HEADER]: controlToken },
      }))
    },
    async restoreGatewayRoute(gateway) {
      if (!activeIngress) throw new Error('No active ingress for target restoration')
      await switchIngress(activeIngress, ingressTarget(gateway as GatewayProcess))
    },
    retainGatewayCandidate(node) {
      retainedGatewayCandidates.add(node as NodeProcess)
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
    async discover(generation: StagedGeneration): Promise<FrozenNodeCatalog> {
      const node = await supervisor.startNode(generation, true)
      try { return freezeNodeRouteCatalog(node.catalog) }
      finally { await stopNode(node) }
    },
    async recoverGateway(generation: StagedGeneration): Promise<boolean> {
      const gateway = supervisor.getActiveGateway()
      let recovered = false
      if (gateway.process.exitCode === null && gateway.process.signalCode === null) {
        if (generation.ingressExecutablePath && (!activeIngress || activeIngress.process.exitCode !== null || activeIngress.process.signalCode !== null)) {
          await publishIngress(generation, gateway, gateway.publicAddress)
          recovered = true
        }
      } else {
        const executablePath = generation.gatewayExecutablePath
        if (!executablePath) throw new Error('Generation has no Gateway executable')
        const node = supervisor.getActiveNode()
        if (node.process.exitCode !== null || node.process.signalCode !== null) {
          await this.activate(generation, gateway.publicAddress)
        } else {
          const replacement = await supervisor.startGateway({ generation, executablePath, node, publicAddress: gateway.publicAddress })
          try {
            assertGenerationIdentity(await supervisor.readGatewayReadiness(replacement), generation)
          } catch (error) {
            await supervisor.stopGateway(replacement)
            throw error
          }
          supervisor.setActiveGateway(replacement)
        }
        recovered = true
      }
      const reconciled = await recoverRetainedCandidates()
      return recovered || reconciled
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
        ...(activeIngress ? { ingressPid: activeIngress.process.pid! } : {}),
      }
    },
    async close() {
      if (activeIngress) await stopGateway(activeIngress, activeIngress.controlToken)
      // Public Go and proxied Node requests still need Node/Bridge during drain.
      await Promise.all([...gateways.values()].map(gateway => stopGateway(gateway)))
      await Promise.all([...children].map(stop))
      retainedGatewayCandidates.clear()
    },
  }
}
