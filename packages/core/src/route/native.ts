import { parseRoutePattern, type ParsedRoutePattern } from './path.js'

export interface NodeRouteConstraints {
  host?: string | { source: string; flags: string }
  version?: string
}

/** Ignore parameter spelling while retaining regex, optional and separator syntax. */
export function nodeRouteStructure(path: string): string {
  let result = '', depth = 0, characterClass = false
  for (let index = 0; index < path.length; index++) {
    const char = path[index]!
    if (depth > 0) {
      result += char
      if (char === '\\') { result += path[++index] ?? ''; continue }
      if (char === '[') characterClass = true
      else if (char === ']') characterClass = false
      else if (!characterClass && char === '(') depth++
      else if (!characterClass && char === ')') depth--
      continue
    }
    if (char === ':' && path[index + 1] === ':') { result += '::'; index++; continue }
    if (char === ':') {
      result += ':'
      while (index + 1 < path.length && !'(-./?'.includes(path[index + 1]!)) index++
      if (path[index + 1] === '(') { result += '('; index++; depth = 1 }
      continue
    }
    result += char
  }
  return result
}

/** A portable snapshot of Fastify's built-in constraints, with no executable values. */
export function freezeNodeConstraints(input: unknown): Readonly<NodeRouteConstraints> | undefined {
  if (input === undefined) return undefined
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new Error('Invalid Node route constraints')
  const value = input as Record<string, unknown>
  if (Object.keys(value).some(key => !['host', 'version'].includes(key))) throw new Error('Unsupported Node route constraints')
  const result: NodeRouteConstraints = {}
  if (value.host !== undefined) {
    if (typeof value.host === 'string' && value.host.length > 0) result.host = value.host
    else {
      const host = value.host as { source?: unknown; flags?: unknown } | null
      if (!host || typeof host !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(host))
        || Object.keys(host).sort().join(',') !== 'flags,source' || typeof host.source !== 'string' || typeof host.flags !== 'string') {
        throw new Error('Invalid Node host constraint')
      }
      const regex = new RegExp(host.source, host.flags)
      if (regex.global || regex.sticky) throw new Error('Stateful Node host constraints are not supported')
      result.host = Object.freeze({ source: regex.source, flags: regex.flags })
    }
  }
  if (value.version !== undefined) {
    if (typeof value.version !== 'string' || !value.version) throw new Error('Invalid Node version constraint')
    result.version = value.version
  }
  return Object.keys(result).length ? Object.freeze(result) : undefined
}

/** Keep native patterns intact; Fastify validates and executes their syntax during boot. */
export function validateNodeRoutePath(path: string): void {
  if (typeof path !== 'string' || path.length > 8192 || path !== '*' && (!path.startsWith('/') || path.startsWith('//'))
    || /[\x00-\x1f\x7f#]/.test(path) || /%2f|%5c/i.test(path)) throw new Error('Invalid native Node route path')
  const prefix = path.slice(1).split('/').findIndex(segment => segment.includes(':') || segment.includes('*'))
  const literals = path.slice(1).split('/').slice(0, prefix < 0 ? undefined : prefix)
  if (literals.some(segment => segment === '.' || segment === '..')) throw new Error('Invalid native Node route path')
}

/** Only used to reject possible cross-runtime shadows, never to match requests. */
export function nodeRouteEnvelope(path: string): { pattern: ParsedRoutePattern; complex: boolean } {
  validateNodeRoutePath(path)
  try { return { pattern: parseRoutePattern(path), complex: false } } catch {}
  const segments = path.slice(1).split('/')
  const dynamic = segments.findIndex(segment => /[:*?(\\]/.test(segment))
  const prefix = segments.slice(0, dynamic < 0 ? 0 : dynamic)
  const envelope = '/' + [...prefix, '*'].join('/')
  return { pattern: parseRoutePattern(envelope), complex: true }
}
