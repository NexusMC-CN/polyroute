import { createHash } from 'node:crypto'

export type RouteLanguage = 'typescript' | 'rescript' | 'go' | 'plugin'

// Match Unicode scalar values in both Unicode-mode JSON Schema validators and
// regular expressions that work on UTF-16 code units.
export const routeIdPattern = '^(?:[^\\uD800-\\uDFFF]|[\\uD800-\\uDBFF][\\uDC00-\\uDFFF])+(?![\\s\\S])'
const validRouteId = new RegExp(routeIdPattern)

export interface RouteIdInput {
  namespace: string
  language: RouteLanguage
  /** Project-relative source path; both Windows and POSIX separators are accepted. */
  sourceFile: string
  /** An opaque stable identity chosen by the user. */
  explicitId?: string
}

export interface RouteIdAssignment {
  id: string
  sourceFile: string
  language: RouteLanguage
}

/** Normalize project-relative source identity independently of URL path parsing. */
export function normalizeSourcePath(sourceFile: string): string {
  const normalized = sourceFile.replaceAll('\\', '/')
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    /^[a-z]:/i.test(normalized) ||
    normalized.includes('\0')
  ) {
    throw new Error(`Invalid source file ${JSON.stringify(sourceFile)}: expected a project-relative path`)
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Invalid source file ${JSON.stringify(sourceFile)}: empty and traversal segments are not supported`)
  }
  return segments.join('/')
}

export function deriveRouteId(input: RouteIdInput): string {
  if (input.namespace.length === 0) throw new Error('Route namespace must not be empty')
  const sourceFile = normalizeSourcePath(input.sourceFile)
  if (input.explicitId !== undefined) {
    assertRouteId(input.explicitId, 'Explicit route id')
    return input.explicitId
  }
  const identity = JSON.stringify([input.namespace, input.language, sourceFile])
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 16)
  return `route_${digest}`
}

function assertRouteId(id: string, label: string): void {
  if (id.length === 0) throw new Error(`${label} must not be empty`)
  if (!validRouteId.test(id)) throw new Error(`${label} must contain well-formed Unicode`)
}

/** Rejects truncated-hash or explicit-id collisions across a complete route set. */
export function assertUniqueRouteIds(assignments: readonly RouteIdAssignment[]): void {
  const identityById = new Map<string, { sourceFile: string; language: RouteLanguage }>()
  for (const { id, sourceFile, language } of assignments) {
    assertRouteId(id, 'Route id')
    const normalizedSource = normalizeSourcePath(sourceFile)
    const priorIdentity = identityById.get(id)
    if (priorIdentity !== undefined && priorIdentity.sourceFile !== normalizedSource) {
      throw new Error(
        `Route id collision ${JSON.stringify(id)} between ${JSON.stringify(priorIdentity.sourceFile)} and ${JSON.stringify(normalizedSource)}`,
      )
    }
    if (priorIdentity !== undefined && priorIdentity.language !== language) {
      throw new Error(
        `Route id collision ${JSON.stringify(id)} is assigned to multiple languages: ${JSON.stringify(priorIdentity.language)} and ${JSON.stringify(language)}`,
      )
    }
    identityById.set(id, { sourceFile: normalizedSource, language })
  }
}
