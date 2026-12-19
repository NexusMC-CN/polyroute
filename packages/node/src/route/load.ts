import { readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseManifest, type RuntimeRoute } from '@nexusmc-cn/polyroute-core'
import type { RouteHandlerMethod } from 'fastify'

type NodeRoute = Extract<RuntimeRoute, { runtime: 'node' }> & {
  language: 'typescript' | 'rescript'
  entry: string
  exportName: string
}

export async function loadRoutes(manifestPath: string, expectedNodeArtifactId?: string) {
  const resolvedManifest = await realpath(manifestPath)
  const manifest = parseManifest(JSON.parse(await readFile(resolvedManifest, 'utf8')))
  if (expectedNodeArtifactId !== undefined && manifest.nodeArtifactId !== expectedNodeArtifactId) {
    throw new Error('Manifest.nodeArtifactId does not match the expected Node artifact')
  }

  const root = await realpath(dirname(resolve(manifestPath)))
  assertInside(root, resolvedManifest)
  const routes = new Map<NodeRoute, RouteHandlerMethod>()
  for (const route of manifest.routes) {
    if (route.runtime !== 'node' || route.language === 'plugin') continue
    try {
      const filename = await realpath(resolve(root, route.entry))
      assertInside(root, filename)
      const url = pathToFileURL(filename).href
      const module: Record<string, unknown> = await import(/* @vite-ignore */ url)
      const handler = module[route.exportName]
      if (!Object.hasOwn(module, route.exportName) || typeof handler !== 'function') {
        throw new Error(`Export ${JSON.stringify(route.exportName)} is missing or is not a function`)
      }
      routes.set(route, handler as RouteHandlerMethod)
    } catch (cause) {
      throw new Error(
        `Unable to load Node route ${JSON.stringify(route.id)} from ${route.entry}: ${(cause as Error).message}`,
        { cause },
      )
    }
  }
  return { manifest, routes }
}

function assertInside(root: string, filename: string) {
  const path = relative(root, filename)
  if (path === '' || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) {
    throw new Error('Artifact path must remain inside its generation directory')
  }
}
