import { fork, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createServer, type AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { freezeNodeRouteCatalog, type FrozenNodeCatalog } from '@nexusmc-cn/polyroute-core'
import { fileURLToPath } from 'node:url'
import {
  CONTROL_TOKEN_HEADER, GATEWAY_READY_PATH, NODE_PROBE_HEADER, NODE_READY_PATH, NODE_TOKEN_HEADER, RELOAD_PATH,
  parseGatewayReadiness, parseNodeReadiness, parseReloadResponse, type ActivationRequest, type ReloadRequest,
  ACTIVATE_PATH, parseActivationRequest, parseGatewayStartup, parseNodeStartup, type IpcBridgeConnection,
} from '@nexusmc-cn/polyroute-shared'
import type {
  GatewayIdentity, GenerationSupervisor, ManagedGatewayProcess, ManagedNodeRuntime, StagedGeneration,
} from '../generation/build.js'
import { launchIngress, switchIngress, type IngressProcess, type IngressTarget } from './ingress.js'
import { RecoveryCoordinator } from './recovery.js'
import { resolveIngress, type IngressOptions } from '../config/ingress.js'

interface NodeProcess extends ManagedNodeRuntime {
  process: ChildProcess
  gateway: GatewayProcess
  catalog?: FrozenNodeCatalog
}

interface GatewayProcess extends ManagedGatewayProcess {
  controlProtocol?:3
  process: ChildProcess
  controlAddress: string
  gatewayArtifactId: string
  bridge?: IpcBridgeConnection
  ingressToken?: string
  backendAddress?: string
  identity: GatewayIdentity
}

interface PendingNodeRecovery {
  generation: StagedGeneration
  previous: NodeProcess
  candidate: NodeProcess
  request: ReloadRequest
  ingressFailures: number
  ingressFailedSince?: number
  ingressTarget?: IngressTarget
}

interface PendingGatewayRecovery {
  generation: StagedGeneration
  previousGateway: GatewayProcess
  previousNode: NodeProcess
  gateway: GatewayProcess
  node: NodeProcess
  activationRequest: ActivationRequest
  previousStopped: boolean
  bridgeRebindRequired: boolean
  bridgeConfirmed: boolean
  ingressTarget?: IngressTarget
  ingressFailures: number
  ingressFailedSince?: number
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

function waitStartup<T>(child: ChildProcess, readiness: Promise<T>, label: string, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => fail(new Error(label + ' did not become ready')), 20_000)
    function cleanup() {
      clearTimeout(timeout)
      child.off('exit', exited)
      child.off('error', fail)
      signal?.removeEventListener('abort', aborted)
    }
    function fail(error: unknown) {
      cleanup()
      reject(error)
    }
    function exited(code: number | null, signal: string | null) {
      fail(new Error(label + ' exited before readiness (' + (signal ?? code) + ')'))
    }
    function aborted() { fail(signal?.reason ?? new Error(label + ' cancelled')) }
    readiness.then((value) => { cleanup(); resolve(value) }, fail)
    if (signal?.aborted) { aborted(); return }
    signal?.addEventListener('abort', aborted, { once: true })
    child.once('exit', exited)
    child.once('error', fail)
  })
}

export async function updateNodeBridgeConnection(node: BridgeRebindNode, gateway: BridgeRebindGateway, signal?: AbortSignal): Promise<void> {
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
  try { await waitStartup(node.process, acknowledged, 'Node bridge reconnection', signal); node.gateway = gateway }
  finally { node.process.off('message', listener) }
}

async function stop(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, 'exit')
  if (child.connected) child.disconnect()
  else child.kill()
  await waitForExit(child, exit)
}

export async function waitForExit(child: ChildProcess, exit: Promise<unknown>, graceMs = 2000, forceGraceMs = 1000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([exit.catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs) })])
    clearTimeout(timer)
    timer = undefined
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGKILL')
    await Promise.race([exit.catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, forceGraceMs) })])
    if (child.exitCode === null && child.signalCode === null) throw new Error('Child process did not exit after forced termination')
  } finally { clearTimeout(timer) }
}

function parseOrigin(value: unknown): string {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value)) {
    throw new Error('Node Runtime returned an invalid listener address')
  }
  return value
}

async function requestJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(5_000)
  const response = await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' })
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

function childAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

function nodeReloadRequest(generation: StagedGeneration, node: ManagedNodeRuntime): ReloadRequest {
  return {
    ...generationIdentity(generation),
    manifestPath: generation.manifest.generationId + '/manifest.json',
    nodeEndpoint: node.endpoint,
    nodeToken: node.nodeToken,
    ...(node.nodeInstanceId&&node.gatewayControlProtocol===3?{nodeInstanceId:node.nodeInstanceId}:{}),
  }
}

async function availableLoopbackAddress(): Promise<string> {
  const listener = createServer()
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', () => { listener.off('error', reject); resolve() })
  })
  const address = listener.address() as AddressInfo
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return '127.0.0.1:' + address.port
}

export function assertGenerationIdentity(actual: GatewayIdentity, generation: StagedGeneration) {
  const expected = generationIdentity(generation)
  for (const key of Object.keys(expected) as (keyof GatewayIdentity)[]) {
    if (actual[key] !== expected[key]) throw new Error('Gateway identity mismatch for ' + key)
  }
}

export function createSupervisor(root: string, buildRoot: string, onDiagnostic: (message: string) => void, ingress: IngressOptions = {}) {
  const trustedProxies = Object.freeze([...resolveIngress(ingress).trustedProxies])
  const controlToken = createToken()
  const children = new Set<ChildProcess>()
  const gateways = new Map<ChildProcess, GatewayProcess>()
  const retainedGatewayCandidates = new Set<NodeProcess>()
  const recovery = new RecoveryCoordinator()
  let activeNode: NodeProcess | undefined
  let activeGateway: GatewayProcess | undefined
  let activeIngress: IngressProcess | undefined
  let pendingNode: PendingNodeRecovery | undefined
  let pendingGateway: PendingGatewayRecovery | undefined
  let pendingIngress = false
  let pendingIngressTarget: IngressTarget | undefined
  let closing = false
  let recoveryController: AbortController | undefined
  let recoverySignal: AbortSignal | undefined
  let recoveryFlight: Promise<boolean> | undefined

  const controlRequest = (url: string, init: RequestInit) => requestJson(url, init, recoverySignal)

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
    const child = spawn(gatewayExecutablePath, flags, { cwd: root, env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: bridgeToken, POLYROUTE_INGRESS_TOKEN: ingressToken, POLYROUTE_NODE_INSTANCE_ID:node?.nodeInstanceId??'' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    track(child)
    const lines = createInterface({ input: child.stdout! })
    const startup = waitStartup(child, once(lines, 'line').then(([line]) => JSON.parse(line) as Record<string, unknown>), 'Go Gateway', recoverySignal)
    lines.on('line', (line) => { if (!line.trimStart().startsWith('{')) onDiagnostic(line) })
    return { child, startup, bridgeToken, ingressToken }
  }

  const alive = (gateway: GatewayProcess | undefined): gateway is GatewayProcess => Boolean(gateway && childAlive(gateway.process))

  async function prepareGateway(generation: StagedGeneration): Promise<GatewayProcess> {
    const { child, startup, bridgeToken, ingressToken } = launchGateway(generation, undefined, '127.0.0.1:0', false, true)
    try {
      const ready = parseGatewayStartup(await startup, bridgeToken)
      assertGenerationIdentity(ready, generation)
      if (ready.publicAddress !== '') throw new Error('Candidate Gateway opened a public listener before activation')
      const gateway = { process: child, publicAddress: '', controlAddress: ready.controlAddress, controlProtocol:ready.controlProtocol, gatewayArtifactId: ready.gatewayArtifactId, bridge: ready.bridge, ingressToken, identity: generationIdentity(generation) }
      gateways.set(child, gateway)
      return gateway
    } catch (error) { await stop(child); throw error }
  }

  async function stopGateway(gateway: Pick<GatewayProcess, 'process' | 'controlAddress'>, token = controlToken) {
    const child = gateway.process
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (!gateway.controlAddress) return stop(child)
    const stopStartedAt = performance.now()
    const exited = once(child, 'exit')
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
    // Leave a total of at most three seconds for the control request and both
    // termination phases. The request itself is capped at 500ms.
    const remainingMs = Math.max(0, 3000 - (performance.now() - stopStartedAt))
    const gracefulMs = Math.min(1500, remainingMs)
    await waitForExit(child, exited, gracefulMs, remainingMs - gracefulMs)
  }

  function ingressTarget(gateway: GatewayProcess) {
    if (!gateway.backendAddress || !gateway.ingressToken) throw new Error('Gateway is missing authenticated ingress target')
    return { ...gateway.identity, endpoint: 'http://' + gateway.backendAddress, token: gateway.ingressToken }
  }

  async function publishIngress(generation: StagedGeneration, gateway: GatewayProcess, address: string, target = ingressTarget(gateway)) {
    if (!generation.ingressExecutablePath || !generation.ingressArtifactId) throw new Error('Generation has no ingress artifact')
    if (activeIngress && activeIngress.process.exitCode === null && activeIngress.process.signalCode === null) {
      if (activeIngress.artifactId !== generation.ingressArtifactId) throw new Error('Ingress implementation changed; restart the application to upgrade the public entry')
      await switchIngress(activeIngress, target, recoverySignal)
    } else {
      activeIngress = await launchIngress(generation.ingressExecutablePath, generation.ingressArtifactId, address, target, createToken(), onDiagnostic, recoverySignal, trustedProxies)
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

  async function restartIngressForTarget(generation: StagedGeneration, gateway: GatewayProcess, target: IngressTarget): Promise<void> {
    const address = activeIngress?.publicAddress || activeGateway?.publicAddress || gateway.publicAddress
    if (activeIngress) {
      await stopGateway(activeIngress, activeIngress.controlToken)
      activeIngress = undefined
    }
    await publishIngress(generation, gateway, address, target)
  }

  async function confirmRecoveryIngress(
    generation: StagedGeneration, gateway: GatewayProcess, target: IngressTarget, address: string,
    pending: { ingressFailures: number; ingressFailedSince?: number },
  ): Promise<void> {
    if (!activeIngress || !childAlive(activeIngress.process)) {
      await publishIngress(generation, gateway, address, target)
    } else {
      try {
        await switchIngress(activeIngress, target, recoverySignal)
        gateway.publicAddress = activeIngress.publicAddress
      } catch (error) {
        const now = Date.now()
        if (pending.ingressFailures === 0) pending.ingressFailedSince = now
        pending.ingressFailures += 1
        recovery.failed('ingress', now)
        if (pending.ingressFailures < 3 || now - pending.ingressFailedSince! < 5000) throw error
        await restartIngressForTarget(generation, gateway, target)
      }
    }
    pending.ingressFailures = 0
    pending.ingressFailedSince = undefined
    recovery.succeeded('ingress')
  }

  function gatewayActivationRequest(generation: StagedGeneration, node: NodeProcess, publicAddress: string): ActivationRequest {
    return parseActivationRequest({ ...nodeReloadRequest(generation, node), publicAddress })
  }

  async function activatePrivateGateway(generation: StagedGeneration, gateway: GatewayProcess, request: ActivationRequest) {
    const ready = parseGatewayStartup(await controlRequest('http://' + gateway.controlAddress + ACTIVATE_PATH, {
      method: 'POST', headers: { [CONTROL_TOKEN_HEADER]: controlToken, 'content-type': 'application/json' }, body: JSON.stringify(request),
    }), gateway.bridge?.token ?? '')
    assertGenerationIdentity(ready, generation)
    if(ready.nodeInstanceId!==request.nodeInstanceId)throw new Error('Gateway activated a different Node instance')
    if (!ready.publicAddress) throw new Error('Gateway activation did not bind a public listener')
    if (!request.publicAddress.endsWith(':0') && ready.publicAddress !== request.publicAddress) {
      throw new Error('Gateway activation bound an unexpected public address')
    }
    const selectedAddress = request.publicAddress.endsWith(':0') ? ready.publicAddress : request.publicAddress
    gateway.identity = generationIdentity(generation)
    if (generation.ingressExecutablePath) gateway.backendAddress = selectedAddress
    else gateway.publicAddress = selectedAddress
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
    async startNode(generation: StagedGeneration, discover = false, boundGateway?: GatewayProcess) {
      if (closing) throw new Error('PolyRoute is shutting down')
      const nodeToken = createToken()
      const nodeInstanceId = randomBytes(16).toString('hex')
      const gateway = boundGateway ?? (alive(activeGateway) && activeGateway.gatewayArtifactId === generation.manifest.gatewayArtifactId
        ? activeGateway : await prepareGateway(generation))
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
            if (value?.type === 'polyroute:boot') child.send({ type: 'polyroute:launch', bridge: gateway.bridge ?? null, nodeInstanceId, routeMode: discover ? 'discover' : 'strict' }, error => { if (error) reject(error) })
            else if (value?.type === 'polyroute:ready') {
              try {
                const ready = parseNodeStartup(value)
                if(ready.nodeInstanceId!==nodeInstanceId)throw new Error('Node startup instance identity mismatch')
                if (ready.generationId !== generation.manifest.generationId || ready.nodeArtifactId !== generation.manifest.nodeArtifactId) throw new Error('Node startup identity does not match candidate inputs')
                resolve({ endpoint: ready.endpoint, catalog: ready.catalog })
              } catch (error) { reject(error) }
            }
            else reject(new Error('Invalid Node Runtime startup message'))
          }
          child.on('message', listener)
        })
        const { endpoint, catalog } = await waitStartup(child, readiness, 'Node Runtime', recoverySignal)
        return { ...generationIdentity(generation), endpoint: parseOrigin(endpoint), nodeToken, nodeInstanceId, gatewayControlProtocol:gateway.controlProtocol, process: child, gateway,
          ...(discover ? { catalog: freezeNodeRouteCatalog(catalog) } : {}) }
      } catch (error) {
        await stop(child)
        if (gateway.process !== activeGateway?.process) await stopGateway(gateway)
        throw error
      } finally { child.off('message', listener) }
    },
    async readNodeReadiness(node) {
      return parseNodeReadiness(await controlRequest(node.endpoint + NODE_READY_PATH, {
        headers: { [NODE_TOKEN_HEADER]: node.nodeToken, [NODE_PROBE_HEADER]: '1' },
      }))
    },
    stopNode,
    async drainNode(node:ManagedNodeRuntime){
      const managed=node as NodeProcess,deadline=performance.now()+2000
      while(managed.nodeInstanceId&&managed.gateway.controlProtocol===3&&managed.gateway.bridge&&alive(managed.gateway)&&performance.now()<deadline){
        try{
          const response=await requestJson('http://'+managed.gateway.controlAddress+'/__polyroute/control/bridge/drain?nodeInstanceId='+managed.nodeInstanceId,{headers:{[CONTROL_TOKEN_HEADER]:controlToken}},AbortSignal.timeout(Math.max(1,Math.ceil(deadline-performance.now())))) as {active?:unknown}
          if(response.active===0)break
        }catch{break}
        await new Promise(resolve=>setTimeout(resolve,25))
      }
      await stopNode(node)
    },
    async reloadGateway(gateway, request, token) {
      const response = parseReloadResponse(await controlRequest('http://' + (gateway as GatewayProcess).controlAddress + RELOAD_PATH, {
        method: 'POST',
        headers: { [CONTROL_TOKEN_HEADER]: token, 'content-type': 'application/json' },
        body: JSON.stringify(request),
      }))
      if (response.ok) {
        if(response.nodeInstanceId!==request.nodeInstanceId)throw new Error('Gateway reload acknowledged a different Node instance')
        const managed = gateway as GatewayProcess
        managed.identity = { generationId: response.generationId, gatewayArtifactId: response.gatewayArtifactId, nodeArtifactId: response.nodeArtifactId, goRegistryId: response.goRegistryId }
        if (managed.backendAddress && activeIngress) await switchIngress(activeIngress, ingressTarget(managed), recoverySignal)
      }
      return response
    },
    async checkGateway(generation, node) {
      const { child, startup } = launchGateway(generation, node, '127.0.0.1:0', true)
      try {
        const readiness = parseGatewayReadiness(await startup)
        if (childAlive(child)) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([once(child, 'exit'), new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Go Gateway validation did not exit')), 5000)
            })])
          } finally { clearTimeout(timer) }
        }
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
        await activatePrivateGateway(generation, gateway, gatewayActivationRequest(generation, managedNode,
          generation.ingressExecutablePath ? '127.0.0.1:0' : publicAddress))
        if (generation.ingressExecutablePath) {
          await publishIngress(generation, gateway, publicAddress)
        }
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
      return parseGatewayReadiness(await controlRequest('http://' + (gateway as GatewayProcess).controlAddress + GATEWAY_READY_PATH, {
        headers: { [CONTROL_TOKEN_HEADER]: controlToken },
      }))
    },
    async restoreGatewayRoute(gateway) {
      if (!activeIngress) throw new Error('No active ingress for target restoration')
      await switchIngress(activeIngress, ingressTarget(gateway as GatewayProcess), recoverySignal)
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

  async function healthyNode(node: NodeProcess, generation: StagedGeneration): Promise<boolean> {
    if (!childAlive(node.process)) return false
    try {
      const ready = await supervisor.readNodeReadiness(node)
      return ready.generationId === generation.manifest.generationId && ready.nodeArtifactId === generation.manifest.nodeArtifactId
    } catch { return false }
  }

  async function healthyGateway(gateway: GatewayProcess, generation: StagedGeneration): Promise<boolean> {
    if (!childAlive(gateway.process)) return false
    try { assertGenerationIdentity(await supervisor.readGatewayReadiness(gateway), generation); return true }
    catch { return false }
  }

  async function sendRecoveryReload(gateway: GatewayProcess, generation: StagedGeneration, request: ReloadRequest): Promise<void> {
    const response = parseReloadResponse(await controlRequest('http://' + gateway.controlAddress + RELOAD_PATH, {
      method: 'POST', headers: { [CONTROL_TOKEN_HEADER]: controlToken, 'content-type': 'application/json' }, body: JSON.stringify(request),
    }))
    if (!response.ok) throw new Error('Gateway rejected recovery target: ' + response.error)
    assertGenerationIdentity(response, generation)
  }

  async function ensureGatewayActivated(pending: PendingGatewayRecovery): Promise<void> {
    const { gateway, generation, activationRequest } = pending
    if (!childAlive(gateway.process)) throw new Error('Replacement Gateway exited during recovery')
    if (!generation.ingressExecutablePath && !pending.previousStopped && childAlive(pending.previousGateway.process)) {
      // preview.1 has no separate stable ingress; its public port can only be
      // rebound after the old Gateway releases it.
      await stopGateway(pending.previousGateway)
      pending.previousStopped = true
    }
    try {
      await activatePrivateGateway(generation, gateway, activationRequest)
    } catch (activationError) {
      // Activation may have taken effect before its response was lost. Repeat
      // the exact Node target through reload, then require its readiness.
      const { publicAddress: _publicAddress, ...target } = activationRequest
      await sendRecoveryReload(gateway, generation, target)
      assertGenerationIdentity(await supervisor.readGatewayReadiness(gateway), generation)
      if (generation.ingressExecutablePath) gateway.backendAddress = activationRequest.publicAddress
      else gateway.publicAddress = activationRequest.publicAddress
      return
    }
    assertGenerationIdentity(await supervisor.readGatewayReadiness(gateway), generation)
  }

  async function finishNodeRecovery(): Promise<boolean> {
    const pending = pendingNode!
    if (!recovery.canAttempt('node')) return false
    try {
      if (closing) return false
      const currentGateway = supervisor.getActiveGateway()
      if (!childAlive(currentGateway.process)) {
        if (pendingGateway) return finishGatewayRecovery()
        let replacement: GatewayProcess | undefined
        let replacementNode: NodeProcess | undefined
        try {
          replacement = await prepareGateway(pending.generation)
          const node = childAlive(pending.candidate.process)
            ? pending.candidate
            : await supervisor.startNode(pending.generation, false, replacement)
          replacementNode = node
          pendingGateway = {
            generation: pending.generation, previousGateway: currentGateway, previousNode: pending.previous,
            gateway: replacement, node,
            activationRequest: gatewayActivationRequest(pending.generation, node,
              pending.generation.ingressExecutablePath ? await availableLoopbackAddress() : currentGateway.publicAddress),
            previousStopped: true,
            bridgeRebindRequired: node === pending.candidate && node.gateway.process !== replacement.process,
            bridgeConfirmed: node !== pending.candidate,
            ingressFailures: 0,
          }
          recovery.setPending('gateway', true)
          pendingNode = undefined
          return finishGatewayRecovery()
        } catch (error) {
          if (!pendingGateway) {
            if (replacement) {
              try { await stopGateway(replacement) }
              catch (stopError) { onDiagnostic('Unpublished recovery Gateway could not be stopped: ' + String(stopError)) }
            }
            if (replacementNode && replacementNode !== pending.candidate) {
              try { await stopNode(replacementNode) }
              catch (stopError) { onDiagnostic('Unpublished recovery Node could not be stopped: ' + String(stopError)) }
            }
          }
          recovery.failed('gateway')
          throw error
        }
      }
      if (!childAlive(pending.candidate.process)) {
        const candidate = await supervisor.startNode(pending.generation, false, supervisor.getActiveGateway())
        if (!(await healthyNode(candidate, pending.generation))) {
          await stopNode(candidate)
          throw new Error('Replacement Node readiness does not match the active Manifest')
        }
        pending.candidate = candidate
        pending.request = nodeReloadRequest(pending.generation, candidate)
      }
      const gateway = supervisor.getActiveGateway() as GatewayProcess
      const response = parseReloadResponse(await controlRequest('http://' + gateway.controlAddress + RELOAD_PATH, {
        method: 'POST', headers: { [CONTROL_TOKEN_HEADER]: controlToken, 'content-type': 'application/json' },
        body: JSON.stringify(pending.request),
      }))
      if (!response.ok) throw new Error('Gateway rejected Node recovery: ' + response.error)
      assertGenerationIdentity(response, pending.generation)
      gateway.identity = { generationId: response.generationId, gatewayArtifactId: response.gatewayArtifactId,
        nodeArtifactId: response.nodeArtifactId, goRegistryId: response.goRegistryId }
      if (pending.generation.ingressExecutablePath) {
        pending.ingressTarget ??= ingressTarget(gateway)
        await confirmRecoveryIngress(pending.generation, gateway, pending.ingressTarget, gateway.publicAddress, pending)
      }
      // Only this concrete reload acknowledgement proves the selected endpoint.
      supervisor.setActiveNode(pending.candidate)
      pendingNode = undefined
      pendingIngress = false
      pendingIngressTarget = undefined
      recovery.succeeded('node')
      try { await stopNode(pending.previous) }
      catch (error) { onDiagnostic('Recovered Node Runtime, but the previous child is still tracked for shutdown: ' + (error instanceof Error ? error.message : String(error))) }
      return true
    } catch (error) {
      recovery.failed('node')
      throw error
    }
  }

  async function beginNodeRecovery(generation: StagedGeneration): Promise<boolean> {
    if (!recovery.canAttempt('node') || closing) return false
    let candidate: NodeProcess | undefined
    try {
      candidate = await supervisor.startNode(generation, false, supervisor.getActiveGateway())
      if (!(await healthyNode(candidate, generation))) throw new Error('Replacement Node readiness does not match the active Manifest')
      pendingNode = { generation, previous: supervisor.getActiveNode(), candidate, request: nodeReloadRequest(generation, candidate), ingressFailures: 0 }
      recovery.setPending('node', true)
    } catch (error) {
      if (candidate) await stopNode(candidate)
      recovery.failed('node')
      throw error
    }
    return finishNodeRecovery()
  }

  async function finishGatewayRecovery(): Promise<boolean> {
    const pending = pendingGateway!
    if (!recovery.canAttempt('gateway') || closing) return false
    try {
      if (!childAlive(pending.gateway.process) || !childAlive(pending.node.process)) {
        const reusableNode = pending.node === pending.previousNode && childAlive(pending.previousNode.process)
          && await healthyNode(pending.previousNode, pending.generation)
        if (pending.node !== pending.previousNode && childAlive(pending.node.process)) await stop(pending.node.process)
        if (!childAlive(pending.gateway.process)) {
          pending.gateway = await prepareGateway(pending.generation)
          pending.node = reusableNode
            ? pending.previousNode
            : await supervisor.startNode(pending.generation, false, pending.gateway)
          pending.bridgeRebindRequired = pending.node === pending.previousNode
          pending.bridgeConfirmed = !pending.bridgeRebindRequired
          const address = pending.generation.ingressExecutablePath
            ? await availableLoopbackAddress() : pending.previousGateway.publicAddress
          pending.activationRequest = gatewayActivationRequest(pending.generation, pending.node, address)
          pending.ingressTarget = undefined
        } else {
          pending.node = await supervisor.startNode(pending.generation, false, pending.gateway)
          pending.bridgeRebindRequired = false
          pending.bridgeConfirmed = true
          pending.activationRequest = gatewayActivationRequest(pending.generation, pending.node, pending.activationRequest.publicAddress)
          pending.ingressTarget = undefined
        }
      }
      if (pending.bridgeRebindRequired && !pending.bridgeConfirmed) {
        await updateNodeBridgeConnection(pending.node, pending.gateway, recoverySignal)
        pending.bridgeConfirmed = true
      }
      if (!(await healthyNode(pending.node, pending.generation))) throw new Error('Recovery Node readiness failed before Gateway activation')
      await ensureGatewayActivated(pending)
      if (pending.generation.ingressExecutablePath) {
        // A same-generation readiness response cannot prove ingress selection.
        pending.ingressTarget ??= ingressTarget(pending.gateway)
        await confirmRecoveryIngress(pending.generation, pending.gateway, pending.ingressTarget, pending.previousGateway.publicAddress, pending)
      }
      supervisor.setActiveGateway(pending.gateway)
      supervisor.setActiveNode(pending.node)
      pendingGateway = undefined
      pendingIngress = false
      pendingIngressTarget = undefined
      recovery.succeeded('gateway')
      recovery.succeeded('node')
      if (pending.previousGateway.process !== pending.gateway.process) {
        try { await stopGateway(pending.previousGateway) }
        catch (error) { onDiagnostic('Recovered Gateway, but the previous child remains tracked for shutdown: ' + (error instanceof Error ? error.message : String(error))) }
      }
      if (pending.previousNode.process !== pending.node.process) {
        try { await stopNode(pending.previousNode) }
        catch (error) { onDiagnostic('Recovered Node Runtime, but the previous child remains tracked for shutdown: ' + (error instanceof Error ? error.message : String(error))) }
      }
      return true
    } catch (error) {
      recovery.failed('gateway')
      throw error
    }
  }

  async function beginGatewayRecovery(generation: StagedGeneration, nodeHealthy: boolean): Promise<boolean> {
    if (!recovery.canAttempt('gateway') || closing) return false
    const previousGateway = supervisor.getActiveGateway()
    const previousNode = supervisor.getActiveNode()
    let gateway: GatewayProcess | undefined
    let node: NodeProcess | undefined
    let pending: PendingGatewayRecovery | undefined
    try {
      gateway = await prepareGateway(generation)
      // A live unhealthy Gateway gets an independent pair. A dead Gateway can
      // reuse its independently healthy Node after the new Bridge is ready.
      node = nodeHealthy && !childAlive(previousGateway.process)
        ? previousNode : await supervisor.startNode(generation, false, gateway)
      if (!(await healthyNode(node, generation))) throw new Error('Replacement Node readiness does not match the active Manifest')
      const publicAddress = generation.ingressExecutablePath ? await availableLoopbackAddress() : previousGateway.publicAddress
      const activationRequest = gatewayActivationRequest(generation, node, publicAddress)
      pending = { generation, previousGateway, previousNode, gateway, node, activationRequest, previousStopped: false,
        bridgeRebindRequired: node === previousNode, bridgeConfirmed: node !== previousNode, ingressFailures: 0 }
      pendingGateway = pending
      recovery.setPending('gateway', true)
    } catch (error) {
      if (pending === undefined || pendingGateway !== pending) {
        if (gateway) {
          try { await stopGateway(gateway) }
          catch (stopError) { onDiagnostic('Unpublished Gateway candidate could not be stopped: ' + String(stopError)) }
        }
        if (node && node !== previousNode) {
          try { await stopNode(node) }
          catch (stopError) { onDiagnostic('Unpublished Node candidate could not be stopped: ' + String(stopError)) }
        }
      }
      recovery.failed('gateway')
      throw error
    }
    return finishGatewayRecovery()
  }

  async function recover(generation: StagedGeneration): Promise<boolean> {
    if (closing) return false
    if (pendingGateway) return finishGatewayRecovery()
    if (pendingNode) return finishNodeRecovery()
    const node = supervisor.getActiveNode()
    const gateway = supervisor.getActiveGateway()
    const nodeHealthy = await healthyNode(node, generation)
    const replaceNode = recovery.observe('node', nodeHealthy, childAlive(node.process))
    if (!nodeHealthy) {
      // Gateway/ingress readiness includes Node readiness: do not count the same
      // dependency failure against all three components.
      if (!childAlive(gateway.process)) return beginGatewayRecovery(generation, false)
      return replaceNode ? beginNodeRecovery(generation) : false
    }
    const gatewayHealthy = await healthyGateway(gateway, generation)
    const replaceGateway = recovery.observe('gateway', gatewayHealthy, childAlive(gateway.process))
    if (!gatewayHealthy) return replaceGateway ? beginGatewayRecovery(generation, true) : false
    if (retainedGatewayCandidates.size > 0) {
      if (!recovery.canAttempt('ingress')) return false
      try {
        if (generation.ingressExecutablePath && (!activeIngress || !childAlive(activeIngress.process))) {
          pendingIngressTarget ??= ingressTarget(gateway)
          await publishIngress(generation, gateway, gateway.publicAddress, pendingIngressTarget)
          pendingIngressTarget = undefined
        }
        recovery.setPending('ingress', true)
        const reconciled = await recoverRetainedCandidates()
        recovery.succeeded('ingress')
        pendingIngress = false
        pendingIngressTarget = undefined
        return reconciled
      } catch (error) {
        recovery.failed('ingress')
        throw error
      }
    }
    let recovered = false
    if (generation.ingressExecutablePath) {
      if (!activeIngress || !childAlive(activeIngress.process)) {
        if (!recovery.canAttempt('ingress')) return false
        try {
          pendingIngressTarget ??= ingressTarget(gateway)
          await publishIngress(generation, gateway, gateway.publicAddress, pendingIngressTarget)
          recovery.succeeded('ingress'); pendingIngress = false; pendingIngressTarget = undefined; recovered = true
        }
        catch (error) { recovery.failed('ingress'); throw error }
      } else {
        let ingressHealthy = false
        if (!pendingIngress) {
          try {
            const ready = parseGatewayStartup(await controlRequest('http://' + activeIngress.controlAddress + GATEWAY_READY_PATH, { headers: { [CONTROL_TOKEN_HEADER]: activeIngress.controlToken } }), '')
            assertGenerationIdentity(ready, generation)
            ingressHealthy = ready.publicAddress === gateway.publicAddress
          } catch { /* Try the concrete current target before replacing ingress. */ }
        }
        const replaceIngress = recovery.observe('ingress', ingressHealthy, true)
        if (!ingressHealthy && recovery.canAttempt('ingress')) {
          try {
            pendingIngress = true
            recovery.setPending('ingress', true)
            pendingIngressTarget ??= ingressTarget(gateway)
            await switchIngress(activeIngress, pendingIngressTarget, recoverySignal)
            pendingIngress = false
            pendingIngressTarget = undefined
            recovery.succeeded('ingress')
            recovered = true
          } catch (error) {
            recovery.failed('ingress')
            if (replaceIngress && recovery.attemptCount('ingress') >= 3) {
              const target = pendingIngressTarget ?? ingressTarget(gateway)
              await stopGateway(activeIngress, activeIngress.controlToken)
              activeIngress = undefined
              await publishIngress(generation, gateway, gateway.publicAddress, target)
              pendingIngress = false
              pendingIngressTarget = undefined
              recovery.succeeded('ingress')
              recovered = true
            } else throw error
          }
        }
      }
    }
    const reconciled = await recoverRetainedCandidates()
    return recovered || reconciled
  }

  return {
    supervisor,
    async discover(generation: StagedGeneration): Promise<FrozenNodeCatalog> {
      const node = await supervisor.startNode(generation, true)
      try { return freezeNodeRouteCatalog(node.catalog) }
      finally { await stopNode(node) }
    },
    async recoverGateway(generation: StagedGeneration): Promise<boolean> {
      if (closing) return false
      if (recoveryFlight) return recoveryFlight
      const controller = new AbortController()
      recoveryController = controller
      // Leave up to ten seconds in the 30-second round budget for bounded
      // teardown of a Node/Gateway candidate pair after the operation deadline.
      recoverySignal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)])
      const flight = Promise.resolve().then(() => recover(generation)).finally(() => {
        controller.abort()
        if (recoveryController === controller) { recoveryController = undefined; recoverySignal = undefined }
        if (recoveryFlight === flight) recoveryFlight = undefined
      })
      recoveryFlight = flight
      return flight
    },
    cancelRecovery() { closing = true; recoveryController?.abort(new Error('PolyRoute is shutting down')) },
    recoveryReady(): boolean { return !closing && !recovery.blocksPublication() && retainedGatewayCandidates.size === 0 },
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
      closing = true
      recoveryController?.abort(new Error('PolyRoute is shutting down'))
      await recoveryFlight?.catch(() => undefined)
      const cleanupErrors: unknown[] = []
      if (activeIngress) {
        try { await stopGateway(activeIngress, activeIngress.controlToken) }
        catch (error) { cleanupErrors.push(error) }
      }
      // Public Go and proxied Node requests still need Node/Bridge during drain.
      const gatewayStops = await Promise.allSettled([...gateways.values()].map(gateway => stopGateway(gateway)))
      cleanupErrors.push(...gatewayStops.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason))
      const childStops = await Promise.allSettled([...children].map(stop))
      cleanupErrors.push(...childStops.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason))
      retainedGatewayCandidates.clear()
      pendingNode = undefined
      pendingGateway = undefined
      if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'One or more managed child processes could not be stopped')
    },
  }
}
