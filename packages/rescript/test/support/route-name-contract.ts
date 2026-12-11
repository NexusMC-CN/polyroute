import { basename } from 'node:path'

/** PoC acceptance boundary; the production scanner/adapter must apply this contract. */
export function validatePocRouteNames(routeSources: string[], projectSources: string[]) {
  const routes = routeSources.map(source => {
    const match = /^route_([A-Z][A-Za-z0-9_]*)\.res$/.exec(basename(source))
    if (!match) throw new Error(`${source}: preview requires route_<UniqueModuleName>.res with an uppercase module name`)
    return { source, uniqueName: match[1]!, compilerModule: `Route_${match[1]}` }
  })
  for (const route of routes) {
    const others = projectSources.filter(source => source !== route.source && source.endsWith('.res'))
    for (const source of others) {
      const stem = basename(source, '.res')
      const compilerModule = stem.charAt(0).toUpperCase() + stem.slice(1)
      if (compilerModule === route.compilerModule || compilerModule === route.uniqueName) {
        throw new Error(`${route.source}: ReScript module ${route.uniqueName} is not unique; conflicts with ${source}`)
      }
    }
  }
  return routes
}
