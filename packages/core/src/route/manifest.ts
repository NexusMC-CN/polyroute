import type { RouteBase, RouteBuildDescriptor } from './descriptor.js'
import { HTTP_METHODS, NODE_HTTP_METHODS, validateRouteSet } from './conflict.js'
import { freezeNodeConstraints, type NodeRouteConstraints } from './native.js'
import { assertUniqueRouteIds, routeIdPattern } from './id.js'

export type RuntimeRoute = RouteBase & (
  | {
      language: Extract<RouteBuildDescriptor, { language: 'typescript' | 'rescript' }>['language']
      runtime: 'node'
      /** Forward-slash JavaScript artifact path relative to the generation directory. */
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
      handlerKey: string
      catchAllParam?: string
    }
)

export interface RouteManifest {
  manifestVersion: 1
  generationId: string
  gatewayArtifactId: string
  nodeArtifactId: string
  goRegistryId: string
  routes: RuntimeRoute[]
}

export type ManifestExpectations = Partial<Pick<RouteManifest, 'gatewayArtifactId' | 'goRegistryId'>>

type Schema =
  | { const: string | number }
  | { enum: readonly string[] }
  | { type: 'string'; minLength?: number; pattern?: string }
  | { type: 'array'; items: Schema }
  | { oneOf: readonly Schema[] }
  | ObjectSchema

interface ObjectSchema {
  type: 'object'
  properties: Readonly<Record<string, Schema>>
  required: readonly string[]
  additionalProperties: false
}

function objectSchema<T extends Record<string, Schema>>(properties: T) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } as const
}

const nonEmpty = { type: 'string', minLength: 1 } as const
const nonBlank = { ...nonEmpty, pattern: '\\S' }
const sourceSegment = '(?!\\.{1,2}(?:/|$))[^/\\\\\\x00]+'
const artifactSegment = '[^/\\\\:\\x00-\\x1f\\x7f]*[^/\\\\:. \\x00-\\x1f\\x7f]'
const routeBase = {
  id: { ...nonEmpty, pattern: routeIdPattern },
  path: { ...nonEmpty, pattern: '^(?:/|\\*$)' },
  method: { enum: NODE_HTTP_METHODS },
  source: { ...nonBlank, pattern: '^(?![a-zA-Z]:)(?=.*\\S)' + sourceSegment + '(?:/' + sourceSegment + ')*$' },
}

const nodeRoute = objectSchema({
  ...routeBase,
  method: { enum: HTTP_METHODS },
  language: { enum: ['typescript', 'rescript'] },
  runtime: { const: 'node' },
  entry: { ...nonEmpty, pattern: '^(?=.+\\.(?:js|mjs|cjs)$)' + artifactSegment + '(?:/' + artifactSegment + ')*$' },
  exportName: nonEmpty,
})

const pluginRequired = objectSchema({
  ...routeBase,
  language: { const: 'plugin' },
  runtime: { const: 'node' },
  pluginName: { ...nonEmpty, pattern: '\\S' },
})
const constraintsSchema: ObjectSchema = {
  type: 'object', required: [], additionalProperties: false,
  properties: {
    host: { oneOf: [nonEmpty, objectSchema({ source: { type: 'string' }, flags: { type: 'string' } })] },
    version: nonEmpty,
  },
}
const pluginRoute: ObjectSchema = { ...pluginRequired, properties: { ...pluginRequired.properties, constraints: constraintsSchema } }

const goRouteRequired = objectSchema({
  ...routeBase,
  method: { enum: HTTP_METHODS },
  language: { const: 'go' },
  runtime: { const: 'go' },
  handlerKey: { ...nonEmpty, pattern: '^[A-Za-z_][A-Za-z0-9_-]*(?![\\s\\S])' },
})
const goRoute: ObjectSchema = {
  ...goRouteRequired,
  properties: {
    ...goRouteRequired.properties,
    catchAllParam: { ...nonEmpty, pattern: '^[A-Za-z_][A-Za-z0-9_]*(?![\\s\\S])' },
  },
}

/** Structural validation. Collection-wide identity and route conflict rules apply in parseManifest. */
export const routeManifestSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  ...objectSchema({
    manifestVersion: { const: 1 },
    generationId: nonBlank,
    gatewayArtifactId: nonBlank,
    nodeArtifactId: nonBlank,
    goRegistryId: nonBlank,
    routes: { type: 'array', items: { oneOf: [nodeRoute, goRoute, pluginRoute] } },
  }),
}

function objectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Evaluate the JSON Schema keywords used by this contract. */
function schemaError(schema: Schema, value: unknown, at: string): string | undefined {
  if ('const' in schema) {
    return value === schema.const ? undefined : `${at} must be ${JSON.stringify(schema.const)}`
  }
  if ('enum' in schema) {
    return typeof value === 'string' && schema.enum.includes(value)
      ? undefined
      : `${at} must be one of ${schema.enum.join(', ')}`
  }
  if ('oneOf' in schema) {
    // The alternatives are disjoint on language. Validate the selected branch
    // so a missing runtime field or an unexpected property has its own diagnostic.
    const language = objectValue(value) ? value.language : undefined
    if (!schema.oneOf.every(variant => 'type' in variant && variant.type === 'object' && 'language' in variant.properties)) {
      return schema.oneOf.filter(variant => !schemaError(variant, value, at)).length === 1 ? undefined : `${at} has an invalid value`
    }
    const selected = (schema.oneOf as readonly ObjectSchema[]).find((variant) => !schemaError(variant.properties.language!, language, 'language'))
    return selected
      ? schemaError(selected, value, at)
      : `${at}.language must be typescript, rescript, go, or plugin`
  }
  switch (schema.type) {
    case 'string':
      return typeof value === 'string' && value.length >= (schema.minLength ?? 0)
        && (!schema.pattern || new RegExp(schema.pattern).test(value))
        ? undefined
        : `${at} has an invalid string value`
    case 'array':
      if (!Array.isArray(value)) return `${at} must be an array`
      for (let index = 0; index < value.length; index++) {
        const error = schemaError(schema.items, value[index], `${at}[${index}]`)
        if (error) return error
      }
      return undefined
    case 'object':
      if (!objectValue(value)) return `${at} must be an object`
      for (const key of schema.required) {
        const field = `${at}.${key}`
        if (!Object.hasOwn(value, key)) return `${field} is required`
        const error = schemaError(schema.properties[key]!, value[key], field)
        if (error) return error
      }
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) return `${at}.${key} is unexpected`
        if (!schema.required.includes(key)) {
          const error = schemaError(schema.properties[key]!, value[key], `${at}.${key}`)
          if (error) return error
        }
      }
      return undefined
  }
}

export function parseManifest(value: unknown, expected: ManifestExpectations = {}): RouteManifest {
  const error = schemaError(routeManifestSchema, value, 'Manifest')
  if (error) throw new Error(error)
  const manifest = value as RouteManifest

  for (const key of ['gatewayArtifactId', 'goRegistryId'] as const) {
    if (expected[key] !== undefined && manifest[key] !== expected[key]) {
      throw new Error(`Manifest.${key} does not match the running Gateway`)
    }
  }

  assertUniqueRouteIds(manifest.routes.map(({ id, source, language }) => ({ id, sourceFile: source, language })))
  for (const route of manifest.routes) {
    if (route.language === 'plugin') freezeNodeConstraints(route.constraints)
    if (route.runtime !== 'go') continue
    const wildcard = route.path.split('/').includes('*')
    if (wildcard !== (route.catchAllParam !== undefined)) {
      throw new Error(`Manifest route path for ${JSON.stringify(route.id)} requires catchAllParam exactly for a Go catch-all`)
    }
    if (route.catchAllParam && route.path.split('/').includes(':' + route.catchAllParam)) {
      throw new Error(`Manifest catchAllParam for ${JSON.stringify(route.id)} duplicates a route parameter`)
    }
  }
  let conflicts: ReturnType<typeof validateRouteSet>
  try {
    conflicts = validateRouteSet(manifest.routes.map((route) => ({ ...route, methods: [route.method] })))
  } catch (error) {
    throw new Error(`Invalid Manifest route path: ${(error as Error).message}`, { cause: error })
  }
  const firstConflict = conflicts[0]
  if (firstConflict) {
    const { method, canonicalPath, sources } = firstConflict
    throw new Error(`Manifest route collision for ${method} ${canonicalPath} between ${sources.join(' and ')}`)
  }
  return manifest
}
