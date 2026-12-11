import { realpath } from 'node:fs/promises'
import { createGenerationManager, type StagedGeneration } from '../generation/build.js'
import { buildApp, buildWorkspace, checkGoToolchain, projectState } from '../build/app.js'
import { readConfig } from '../config/index.js'
import { createSupervisor } from '../runtime/supervisor.js'
import { assertNoActiveSupervisor, commitGeneration } from '../runtime/control.js'

export interface BuildResult {
  generationId: string
  gatewayArtifactId: string
  nodeArtifactId: string
  goRegistryId: string
}

export function buildResult(generation: StagedGeneration): BuildResult {
  const { generationId, gatewayArtifactId, nodeArtifactId, goRegistryId } = generation.manifest
  return { generationId, gatewayArtifactId, nodeArtifactId, goRegistryId }
}

export async function buildCommand(
  projectRoot: string,
  options: { publish?: boolean; onDiagnostic?: (message: string) => void } = {},
): Promise<BuildResult> {
  projectRoot = await realpath(projectRoot)
  await assertNoActiveSupervisor(projectRoot)
  const config = await readConfig(projectRoot)
  const state = projectState(projectRoot)
  const toolchain = await checkGoToolchain(projectRoot)
  const manager = createGenerationManager(state)
  const staged = await buildWorkspace(projectRoot, async (scratch) => {
    const { candidate } = await buildApp(projectRoot, config, scratch, toolchain)
    return manager.stage(candidate)
  })
  const runtime = createSupervisor(projectRoot, state.buildRoot, options.onDiagnostic ?? console.error)
  try {
    await runtime.validate(staged)
  } finally {
    await runtime.close()
  }
  if (options.publish !== false) {
    await assertNoActiveSupervisor(projectRoot)
    await commitGeneration(projectRoot, staged.manifest.generationId)
  }
  return buildResult(staged)
}
