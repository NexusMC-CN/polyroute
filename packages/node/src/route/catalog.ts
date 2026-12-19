import type { FastifyInstance } from 'fastify'
import { freezeNodeRouteCatalog, type FrozenNodeCatalog } from '@nexusmc-cn/polyroute-core'

const catalogs = new WeakMap<FastifyInstance, FrozenNodeCatalog>()
export function recordRuntimeCatalog(runtime: FastifyInstance, value: unknown): FrozenNodeCatalog {
  const catalog = freezeNodeRouteCatalog(value)
  catalogs.set(runtime, catalog)
  return catalog
}
export function getRuntimeCatalog(runtime: FastifyInstance): FrozenNodeCatalog {
  const catalog = catalogs.get(runtime)
  if (!catalog) throw new Error('Node route catalog is unavailable before readiness')
  return catalog
}
