import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { scanRoutes, type DiscoveredRoute } from '@nexusmc-cn/polyroute-autoload'
import { discoverGoRoutes, inspectGoRegistrations, type GoRegistrationCatalog } from '@nexusmc-cn/polyroute-go'
import { resolveRouting, type ResolvedRouting } from '../config/routing.js'
import type { PolyRouteConfig } from '../config/index.js'
import type { StagedGeneration } from '../generation/build.js'

export const catalogPath = 'go/registrations.json'
export function routingConfig(config: Required<PolyRouteConfig>): ResolvedRouting {
  return resolveRouting(config.routing, config.routing ? {} : config)
}
export async function scanConfiguredRoutes(root: string, config: Required<PolyRouteConfig>): Promise<DiscoveredRoute[]> {
  const filesystem = routingConfig(config).filesystem
  if (filesystem === false) return []
  return scanRoutes({ projectRoot: root, namespace: config.namespace, routesDir: filesystem.directory, routeParams: filesystem.routeParams, excludedDirs: filesystem.exclude, prefix: filesystem.prefix })
}
export async function readRegistrationCatalog(directory: string): Promise<GoRegistrationCatalog | undefined> {
  try { return JSON.parse(await readFile(join(directory, catalogPath), 'utf8')) as GoRegistrationCatalog }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
export function registrationOptions(config: Required<PolyRouteConfig>) { return { namespace: config.namespace, goModuleDir: config.goModuleDir } }
export async function registrationCatalog(root: string, config: Required<PolyRouteConfig>, scratch: string, previous?: StagedGeneration): Promise<GoRegistrationCatalog> {
  const entries = routingConfig(config).go
  let catalog: GoRegistrationCatalog = { routes: [], digest: '' }
  if (entries.length) {
    const options = registrationOptions(config)
    const inspected = await inspectGoRegistrations(root, entries, options)
    const prior = previous ? await readRegistrationCatalog(previous.directory) : undefined
    catalog = prior?.digest === inspected.digest ? prior : await discoverGoRoutes(root, entries, options)
  }
  await mkdir(join(scratch, 'go'), { recursive: true })
  await writeFile(join(scratch, catalogPath), JSON.stringify(catalog) + '\n')
  return catalog
}
