import type { HttpMethod } from './conflict.js'
import type { RouteLanguage } from './id.js'
import type { NodeRouteConstraints } from './native.js'

/** One registration per HTTP method. The same source may register several methods. */
export interface RouteBase {
  id: string
  /** Canonical URL pattern, for example /users/:id. */
  path: string
  method: HttpMethod
  /** Project-relative source path used in diagnostics. */
  source: string
}

export type RouteBuildDescriptor = RouteBase & (
  | {
      language: Exclude<RouteLanguage, 'go' | 'plugin'>
      runtime: 'node'
      entry: string
      exportName: string
    }
  | {
      language: 'plugin'
      runtime: 'node'
      pluginName: string
      constraints?: NodeRouteConstraints
    }
  | {
      language: 'go'
      runtime: 'go'
      importPath: string
      packageName: string
      goPackageKey: string
      handlerKey: string
      catchAllParam?: string
    }
)
