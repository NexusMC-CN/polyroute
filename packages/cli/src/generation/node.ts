import { parseReloadResponse, type ReloadRequest } from '@nexusmc-cn/polyroute-shared'
import type { GenerationManagerOptions, GenerationSupervisor, ManagedNodeRuntime, StagedGeneration } from './build.js'

interface ReloadNodeOptions {
  options: GenerationManagerOptions
  current: StagedGeneration
  next: StagedGeneration
  supervisor: GenerationSupervisor
  writePointer(generationId: string): Promise<void | (() => Promise<void>)>
}

function assertCompatibleNodeUpdate(current: StagedGeneration, next: StagedGeneration): void {
  if (current.ingressArtifactId !== next.ingressArtifactId) throw new Error('Node-only generation must reuse the active ingress artifact')
  if (current.manifest.gatewayArtifactId !== next.manifest.gatewayArtifactId
    || current.manifest.goRegistryId !== next.manifest.goRegistryId) {
    throw new Error('Node-only generation must reuse the active Gateway and Go registry artifacts')
  }
}

function assertNodeIdentity(node: ManagedNodeRuntime, generation: StagedGeneration): void {
  const readiness = {
    generationId: node.generationId,
    nodeArtifactId: node.nodeArtifactId,
  }
  if (readiness.generationId !== generation.manifest.generationId
    || readiness.nodeArtifactId !== generation.manifest.nodeArtifactId) {
    throw new Error('Node readiness does not match the candidate Manifest')
  }
}

export async function assertNodeReadiness(supervisor: GenerationSupervisor, node: ManagedNodeRuntime, generation: StagedGeneration): Promise<void> {
  assertNodeIdentity(node, generation)
  const readiness = await supervisor.readNodeReadiness(node)
  if (readiness.generationId !== generation.manifest.generationId
    || readiness.nodeArtifactId !== generation.manifest.nodeArtifactId) {
    throw new Error('Node readiness does not match the candidate Manifest')
  }
}

/** Publication already committed; cleanup failure must not hide the active ID. */
export async function drainPreviousNode(supervisor: GenerationSupervisor, node: ManagedNodeRuntime): Promise<void> {
  try {
    await supervisor.drainNode(node)
  } catch (error) {
    supervisor.onDiagnostic?.('Generation committed, but the previous Node Runtime could not be drained: '
      + (error instanceof Error ? error.message : String(error)))
  }
}

function assertReloadIdentity(response: { ok: true; generationId: string; gatewayArtifactId: string; nodeArtifactId: string; goRegistryId: string }, generation: StagedGeneration): void {
  const { manifest } = generation
  if (response.generationId !== manifest.generationId
    || response.gatewayArtifactId !== manifest.gatewayArtifactId
    || response.nodeArtifactId !== manifest.nodeArtifactId
    || response.goRegistryId !== manifest.goRegistryId) {
    throw new Error('Gateway reload acknowledgement does not match the candidate Manifest')
  }
}

export async function reloadNodeGeneration({ current, next, supervisor, writePointer }: ReloadNodeOptions): Promise<StagedGeneration> {
  assertCompatibleNodeUpdate(current, next)
  const activeNode = await supervisor.getActiveNode()
  const activeGateway = await supervisor.getActiveGateway()
  let candidateNode: ManagedNodeRuntime | undefined
  let reloadAttempted = false
  try {
    candidateNode = await supervisor.startNode(next)
    await assertNodeReadiness(supervisor, candidateNode, next)
    if (!candidateNode.nodeToken) throw new Error('Candidate Node Runtime did not provide a proxy token')
    const request: ReloadRequest = {
      generationId: next.manifest.generationId,
      gatewayArtifactId: next.manifest.gatewayArtifactId,
      nodeArtifactId: next.manifest.nodeArtifactId,
      goRegistryId: next.manifest.goRegistryId,
      manifestPath: `${next.manifest.generationId}/manifest.json`,
      nodeEndpoint: candidateNode.endpoint,
      nodeToken: candidateNode.nodeToken,
      ...(candidateNode.nodeInstanceId&&candidateNode.gatewayControlProtocol===3?{nodeInstanceId:candidateNode.nodeInstanceId}:{}),
    }
    reloadAttempted = true
    const response = parseReloadResponse(await supervisor.reloadGateway(activeGateway, request, supervisor.controlToken))
    if (!response.ok) throw new Error(`Gateway reload rejected: ${response.error}`)
    assertReloadIdentity(response, next)
    if(response.nodeInstanceId!==request.nodeInstanceId)throw new Error('Gateway reload acknowledged a different Node instance')
    await writePointer(next.manifest.generationId)
  } catch (error) {
    if (reloadAttempted) {
      try {
        const oldNode = activeNode
        if (!oldNode.nodeToken) throw new Error('Last-good Node Runtime did not provide a proxy token')
        const response = parseReloadResponse(await supervisor.reloadGateway(await supervisor.getActiveGateway(), {
          generationId: current.manifest.generationId,
          gatewayArtifactId: current.manifest.gatewayArtifactId,
          nodeArtifactId: current.manifest.nodeArtifactId,
          goRegistryId: current.manifest.goRegistryId,
          manifestPath: `${current.manifest.generationId}/manifest.json`,
          nodeEndpoint: oldNode.endpoint,
          nodeToken: oldNode.nodeToken,
          ...(oldNode.nodeInstanceId&&oldNode.gatewayControlProtocol===3?{nodeInstanceId:oldNode.nodeInstanceId}:{}),
        }, supervisor.controlToken))
        if (!response.ok) throw new Error(`Gateway rollback rejected: ${response.error}`)
        assertReloadIdentity(response, current)
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Node pointer commit failed and Gateway route table restoration failed')
      }
    }
    if (candidateNode) {
      try {
        await supervisor.stopNode(candidateNode)
      } catch (stopError) {
        throw new AggregateError([error, stopError], 'Node candidate failed and could not be stopped')
      }
    }
    throw error
  }

  if (!candidateNode) throw new Error('Node candidate did not start')
  await supervisor.setActiveNode(candidateNode)
  await drainPreviousNode(supervisor, activeNode)
  return next
}
