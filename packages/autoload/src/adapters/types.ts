import { HTTP_METHODS, type HttpMethod, type RouteLanguage } from '@nexusmc-cn/polyroute-core'

export { HTTP_METHODS }
export type { HttpMethod, RouteLanguage }

export interface SourceRoute {
  source: string
  language: Exclude<RouteLanguage, 'plugin'>
  methods: HttpMethod[]
  exports: Partial<Record<HttpMethod, string>>
  packageName?: string
}

export function isHttpMethod(name: string): name is HttpMethod {
  return HTTP_METHODS.some((method) => method === name)
}

export function isMethodName(name: string): boolean {
  const upper = name.toUpperCase()
  return isHttpMethod(upper) || upper === 'CONNECT' || upper === 'TRACE'
}

export function assertMethodExport(source: string, name: string): asserts name is HttpMethod {
  if (!isHttpMethod(name)) {
    throw new Error(`${source}: unknown route export ${JSON.stringify(name)}; expected one of ${HTTP_METHODS.join(', ')}`)
  }
}

export function methodsFromExports(source: string, exports: ReadonlyMap<string, string>) {
  const result: Partial<Record<HttpMethod, string>> = {}
  for (const [name, actualExportName] of exports) {
    assertMethodExport(source, name)
    if (result[name] !== undefined) throw new Error(`${source}: duplicate ${name} route export`)
    result[name] = actualExportName
  }
  return result
}

export function rescriptMethod(name: string): HttpMethod | undefined {
  const upper = name.toUpperCase()
  return isHttpMethod(upper) ? upper : undefined
}

export function sortedMethods(exports: Partial<Record<HttpMethod, string>>): HttpMethod[] {
  return HTTP_METHODS.filter((method) => exports[method] !== undefined)
}
