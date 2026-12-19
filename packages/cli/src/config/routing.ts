import { isAbsolute } from 'node:path'
import { parseRoutePattern } from '@nexusmc-cn/polyroute-core'
import { isGoImportPath } from '@nexusmc-cn/polyroute-go'
import type { GoRouteRegistration } from '@nexusmc-cn/polyroute-go'

export interface FilesystemRouting { directory?: string; prefix?: string; exclude?: readonly string[]; routeParams?: boolean }
export interface RoutingOptions { filesystem?: false | FilesystemRouting; go?: readonly GoRouteRegistration[] }
export interface ResolvedRouting { filesystem: false | Required<FilesystemRouting>; go: readonly GoRouteRegistration[] }

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function relativePath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !isAbsolute(value)
    && !value.includes('\\') && !value.includes('\0') && !value.split('/').includes('..')
}
export function resolveRouting(value: unknown, legacy: { routesDir?: string; routeParams?: boolean }): ResolvedRouting {
  if (value !== undefined && (!object(value) || Object.keys(value).some(key => !['filesystem', 'go'].includes(key)))) throw new Error('Invalid routing configuration')
  const routing = (value ?? {}) as Record<string, unknown>
  const raw = routing.filesystem === undefined ? {} : routing.filesystem
  let filesystem: ResolvedRouting['filesystem'] = false
  if (raw !== false) {
    if (!object(raw) || Object.keys(raw).some(key => !['directory', 'prefix', 'exclude', 'routeParams'].includes(key))) throw new Error('Invalid routing.filesystem configuration')
    if (raw.directory !== undefined && !relativePath(raw.directory)) throw new Error('routing.filesystem.directory must be project-relative')
    if (raw.routeParams !== undefined && typeof raw.routeParams !== 'boolean') throw new Error('Invalid routing.filesystem.routeParams')
    if (raw.directory !== undefined && legacy.routesDir !== undefined && raw.directory !== legacy.routesDir) throw new Error('routing.filesystem.directory conflicts with routesDir')
    if (raw.routeParams !== undefined && legacy.routeParams !== undefined && raw.routeParams !== legacy.routeParams) throw new Error('routing.filesystem.routeParams conflicts with routeParams')
    const prefix = raw.prefix === undefined ? '' : raw.prefix
    if (typeof prefix !== 'string' || (prefix !== '' && (parseRoutePattern(prefix).segments.some(segment => segment.kind !== 'static') || prefix.endsWith('/')))) throw new Error('Invalid routing.filesystem.prefix')
    const exclude = raw.exclude === undefined ? [] : raw.exclude
    if (!Array.isArray(exclude) || !exclude.every(relativePath)) throw new Error('Invalid routing.filesystem.exclude; use project-relative paths or directory names')
    filesystem = { directory: raw.directory as string ?? legacy.routesDir ?? 'src/routes', prefix, exclude, routeParams: raw.routeParams as boolean ?? legacy.routeParams ?? false }
  } else if (legacy.routesDir !== undefined || legacy.routeParams !== undefined) throw new Error('routing.filesystem=false conflicts with legacy routesDir/routeParams')
  const go = routing.go === undefined ? [] : routing.go
  if (!Array.isArray(go)) throw new Error('routing.go must be an array')
  const seen = new Set<string>()
  for (const item of go) {
    if (!object(item) || Object.keys(item).some(key => !['package', 'function'].includes(key)) || typeof item.package !== 'string' || !isGoImportPath(item.package)
      || ['std', 'cmd', 'tool', 'work', 'all'].includes(item.package) || typeof item.function !== 'string' || !/^[A-Z][A-Za-z0-9_]*$/.test(item.function)) throw new Error('routing.go requires a valid package and exported function')
    const key = item.package + '#' + item.function
    if (seen.has(key)) throw new Error('Duplicate routing.go registration: ' + key)
    seen.add(key)
  }
  return { filesystem, go: go as GoRouteRegistration[] }
}
