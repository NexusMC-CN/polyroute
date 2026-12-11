import { loadGeneration } from '../build-generation.js'
import { projectState } from '../build-app.js'
import { commitGeneration, getPreviousGeneration, rollbackRunningSupervisor } from '../supervisor-control.js'
import { createSupervisor } from '../supervisor.js'
import { readCurrentGeneration } from '../current-generation.js'

export async function rollbackCommand(root: string, generationId?: string): Promise<void> {
  const targetId = generationId ?? await getPreviousGeneration(root)
  if (await rollbackRunningSupervisor(root, targetId)) return
  const state = projectState(root)
  const generation = await loadGeneration(state.buildRoot, targetId)
  const runtime = createSupervisor(root, state.buildRoot, console.error)
  try {
    await runtime.validate(generation)
    await commitGeneration(root, generation.manifest.generationId)
  } finally {
    await runtime.close()
  }
}
