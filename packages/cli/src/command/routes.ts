import { readCurrentGeneration } from '../generation/pointer.js'
import { loadGeneration } from '../generation/build.js'
import { projectState } from '../build/app.js'

/** Inspect the frozen current generation, including discovered plugin routes. */
export async function routesCommand(root: string, json = false): Promise<string> {
  const state = projectState(root)
  let generationId: string
  try { generationId = await readCurrentGeneration(state.pointerPath) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('No built generation. Run polyroute build before polyroute routes.')
    throw error
  }
  const { manifest } = await loadGeneration(state.buildRoot, generationId)
  const routes = manifest.routes.map(route => ({
    method: route.method, path: route.path, language: route.language, runtime: route.runtime,
    definition: route.language === 'plugin' || (route.runtime === 'go' && route.handlerKey.startsWith('registered_')) ? 'programmatic' : 'filesystem',
    source: route.source, id: route.id,
  })).sort((a, b) => a.path.localeCompare(b.path, 'en') || a.method.localeCompare(b.method, 'en'))
  if (json) return JSON.stringify(routes, null, 2)
  return 'Current generation: ' + generationId + '\n' + ['METHOD  PATH  LANGUAGE  DEFINITION  SOURCE', ...routes.map(route => [route.method, route.path, route.language, route.definition, route.source].join('  '))].join('\n')
}
