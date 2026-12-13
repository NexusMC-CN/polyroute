import type { GenerationSupervisor, ManagedGatewayProcess, ManagedNodeRuntime, StagedGeneration } from './build.js'
import { assertNodeReadiness, drainPreviousNode } from './node.js'

interface RestartGatewayOptions {
  current: StagedGeneration
  next: StagedGeneration
  supervisor: GenerationSupervisor
  writePointer(generationId: string): Promise<void | (() => Promise<void>)>
}

function assertGatewayIdentity(identity: Awaited<ReturnType<GenerationSupervisor['readGatewayReadiness']>>, generation: StagedGeneration): void {
  const { manifest } = generation
  if (identity.generationId !== manifest.generationId
    || identity.gatewayArtifactId !== manifest.gatewayArtifactId
    || identity.nodeArtifactId !== manifest.nodeArtifactId
    || identity.goRegistryId !== manifest.goRegistryId) {
    throw new Error('Gateway readiness does not match the candidate Manifest')
  }
}

async function restoreGateway(
  current: StagedGeneration,
  supervisor: GenerationSupervisor,
  oldGateway: ManagedGatewayProcess,
  oldNode: ManagedNodeRuntime,
  candidateGateway?: ManagedGatewayProcess,
): Promise<void> {
  const oldBinary = current.gatewayExecutablePath
  if (!oldBinary) throw new Error('Last-good generation has no Gateway executable for rollback')
  if (candidateGateway) await supervisor.stopGateway(candidateGateway)
  const restored = await supervisor.startGateway({
    generation: current,
    executablePath: oldBinary,
    node: oldNode,
    publicAddress: oldGateway.publicAddress,
  })
  assertGatewayIdentity(await supervisor.readGatewayReadiness(restored), current)
  await supervisor.setActiveGateway(restored)
}

export async function restartGatewayGeneration({ current, next, supervisor, writePointer }: RestartGatewayOptions): Promise<StagedGeneration> {
  if (current.ingressExecutablePath && next.ingressExecutablePath && supervisor.restoreGatewayRoute) {
    return handoffGatewayGeneration({ current, next, supervisor, writePointer })
  }
  if (!next.gatewayExecutablePath) throw new Error('Gateway generation has no compiled executable artifact')
  if (!current.gatewayExecutablePath) throw new Error('Last-good generation has no Gateway executable for rollback')
  const activeGateway = await supervisor.getActiveGateway()
  const activeNode = await supervisor.getActiveNode()
  const candidateNode = await supervisor.startNode(next)
  let pointerCommitted = false
  let undoPointer: void | (() => Promise<void>) = undefined
  let oldGatewayStopped = false
  let candidateGateway: ManagedGatewayProcess | undefined
  try {
    await assertNodeReadiness(supervisor, candidateNode, next)
    assertGatewayIdentity(await supervisor.checkGateway(next, candidateNode), next)
    undoPointer = await writePointer(next.manifest.generationId)
    pointerCommitted = true
    await supervisor.stopGateway(activeGateway)
    oldGatewayStopped = true
    candidateGateway = await supervisor.startGateway({
      generation: next,
      executablePath: next.gatewayExecutablePath,
      node: candidateNode,
      publicAddress: activeGateway.publicAddress,
    })
    assertGatewayIdentity(await supervisor.readGatewayReadiness(candidateGateway), next)
  } catch (error) {
    if (pointerCommitted) {
      try {
        if (undoPointer) await undoPointer()
        else await writePointer(current.manifest.generationId)
        let oldGatewayReady = false
        if (!oldGatewayStopped) {
          try {
            assertGatewayIdentity(await supervisor.readGatewayReadiness(activeGateway), current)
            oldGatewayReady = true
          } catch {
            // A stop may have terminated the child before it reported a failure.
            // Make sure it has released the public listener before binding again.
            await supervisor.stopGateway(activeGateway)
          }
        }
        if (!oldGatewayReady) {
          await restoreGateway(current, supervisor, activeGateway, activeNode, candidateGateway)
        }
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Gateway candidate failed and last-good Gateway restoration failed')
      }
    }
    try {
      await supervisor.stopNode(candidateNode)
    } catch (stopError) {
      throw new AggregateError([error, stopError], 'Gateway candidate failed and its Node Runtime could not be stopped')
    }
    throw error
  }
  await supervisor.setActiveNode(candidateNode)
  await supervisor.setActiveGateway(candidateGateway)
  await drainPreviousNode(supervisor, activeNode)
  return next
}

/** Keep the old private Runtime serving until ingress commits the healthy target. */
async function handoffGatewayGeneration({ current, next, supervisor, writePointer }: RestartGatewayOptions): Promise<StagedGeneration> {
  if (!next.gatewayExecutablePath) throw new Error('Candidate has no Go Runtime executable')
  const oldGateway = await supervisor.getActiveGateway()
  const oldNode = await supervisor.getActiveNode()
  const node = await supervisor.startNode(next)
  let gateway: ManagedGatewayProcess | undefined
  let committed = false
  let undo: void | (() => Promise<void>) = undefined
  try {
    await assertNodeReadiness(supervisor, node, next)
    assertGatewayIdentity(await supervisor.checkGateway(next, node), next)
    undo = await writePointer(next.manifest.generationId)
    committed = true
    gateway = await supervisor.startGateway({ generation: next, executablePath: next.gatewayExecutablePath, node, publicAddress: oldGateway.publicAddress })
    assertGatewayIdentity(await supervisor.readGatewayReadiness(gateway), next)
  } catch (error) {
    const errors: unknown[] = [error]
    let routeRestored = !committed
    if (committed) {
      try {
        await supervisor.restoreGatewayRoute!(oldGateway)
        routeRestored = true
      } catch (restoreError) { errors.push(restoreError) }
      try { if (undo) await undo(); else await writePointer(current.manifest.generationId) } catch (pointerError) { errors.push(pointerError) }
    }
    if (routeRestored) {
      if (gateway) { try { await supervisor.stopGateway(gateway) } catch (stopError) { errors.push(stopError) } }
      try { await supervisor.stopNode(node) } catch (stopError) { errors.push(stopError) }
    } else {
      // The ingress may still select this candidate after a lost switch ACK.
      // Its Go/Node pair must survive until routing recovery is confirmed.
      await supervisor.retainGatewayCandidate?.(node)
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Go handoff failed with restoration or cleanup errors')
    throw error
  }
  await supervisor.setActiveNode(node)
  await supervisor.setActiveGateway(gateway!)
  try { await supervisor.stopGateway(oldGateway) }
  catch (error) { supervisor.onDiagnostic?.('Generation committed, but the previous Go Runtime could not be drained: ' + String(error)) }
  await drainPreviousNode(supervisor, oldNode)
  return next
}
