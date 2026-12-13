import type { GenerationManagerOptions, GenerationSupervisor, StagedGeneration } from './build.js'
import { loadGeneration } from './build.js'
import { readCurrentGeneration } from './pointer.js'
import { restartGatewayGeneration } from './gateway.js'
import { reloadNodeGeneration } from './node.js'

interface RollbackOptions {
  options: GenerationManagerOptions
  generationId: string
  supervisor: GenerationSupervisor
  writePointer(generationId: string): Promise<void | (() => Promise<void>)>
}

export async function rollbackGeneration({ options, generationId, supervisor, writePointer }: RollbackOptions): Promise<StagedGeneration> {
  const current = await loadGeneration(options.buildRoot, await readCurrentGeneration(options.pointerPath))
  if (current.manifest.generationId === generationId) return current
  const target = await loadGeneration(options.buildRoot, generationId)
  const nodeOnly = current.manifest.gatewayArtifactId === target.manifest.gatewayArtifactId
    && current.manifest.goRegistryId === target.manifest.goRegistryId
    && current.ingressArtifactId === target.ingressArtifactId
  if (nodeOnly) {
    return reloadNodeGeneration({ options, current, next: target, supervisor, writePointer })
  }
  return restartGatewayGeneration({ current, next: target, supervisor, writePointer })
}
