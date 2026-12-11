import { assertUniqueRouteIds, HTTP_METHODS, type HttpMethod } from '@nexusmc/polyroute-core'
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { PolyRoutePlugin, RuntimePlugin } from './index.js'

const executeNode = promisify(execFile)

export interface PluginRouteDeclaration {
  readonly id: string
  readonly path: string
  readonly methods: readonly HttpMethod[]
}

export interface PluginDescriptor {
  readonly name: string
  readonly module: string
  readonly export?: string
  readonly options?: Record<string, unknown>
  readonly routes?: readonly PluginRouteDeclaration[]
  readonly includes?: Readonly<Record<string, string>>
}

/** Validate configuration data before module loading or generation staging. */
export function validatePluginDescriptors(value: unknown): PluginDescriptor[] {
  if (!Array.isArray(value)) throw new Error('plugins must be an array')
  const names = new Set<string>()
  const routeIds = new Set<string>()
  const assignments: { id: string; sourceFile: string; language: 'plugin' }[] = []

  const descriptors = value.map((item, index) => {
    const at = `plugins[${index}]`
    if (!isRecord(item)) throw new Error(`${at} must be an object`)
    onlyKeys(item, ['name', 'module', 'export', 'options', 'routes', 'includes'], at)
    const name = nonBlank(item.name, `${at}.name`)
    const module = nonBlank(item.module, `${at}.module`)
    if (names.has(name)) throw new Error(`Duplicate Node plugin: ${name}`)
    names.add(name)

    const descriptor: PluginDescriptor = { name, module }
    if (item.export !== undefined) (descriptor as { export?: string }).export = nonBlank(item.export, `${at}.export`)
    if (item.options !== undefined) (descriptor as { options?: Record<string, unknown> }).options = jsonObject(item.options, `${at}.options`)
    if (item.routes !== undefined) {
      if (!Array.isArray(item.routes)) throw new Error(`${at}.routes must be an array`)
      const routes = item.routes.map((route, routeIndex) => {
        const routeAt = `${at}.routes[${routeIndex}]`
        if (!isRecord(route)) throw new Error(`${routeAt} must be an object`)
        onlyKeys(route, ['id', 'path', 'methods'], routeAt)
        const id = nonBlank(route.id, `${routeAt}.id`)
        if (routeIds.has(id)) throw new Error(`Duplicate plugin route id: ${id}`)
        routeIds.add(id)
        assignments.push({ id, sourceFile: `plugins/descriptor-${index}/routes/route-${routeIndex}.js`, language: 'plugin' })
        const path = validRoutePath(route.path, `${routeAt}.path`)
        if (!Array.isArray(route.methods) || route.methods.length === 0) {
          throw new Error(`${routeAt}.methods must be a non-empty array`)
        }
        const methods = route.methods.map((method, methodIndex) => {
          if (typeof method !== 'string' || !HTTP_METHODS.includes(method as HttpMethod)) {
            throw new Error(`${routeAt}.methods[${methodIndex}] must be one of ${HTTP_METHODS.join(', ')}`)
          }
          return method as HttpMethod
        })
        if (new Set(methods).size !== methods.length) throw new Error(`${routeAt}.methods must not contain duplicates`)
        return { id, path, methods }
      })
      ;(descriptor as { routes?: readonly PluginRouteDeclaration[] }).routes = routes
    }
    if (item.includes !== undefined) {
      if (!isRecord(item.includes)) throw new Error(`${at}.includes must be an object`)
      const includes: Record<string, string> = {}
      for (const [key, relativePath] of Object.entries(item.includes)) {
        if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(key)) {
          throw new Error(`${at}.includes key ${JSON.stringify(key)} must be a dot path to a plugin option`)
        }
        includes[key] = safeRelativePath(relativePath, `${at}.includes.${key}`)
        if (!optionPathExists(item.options, key)) {
          throw new Error(`${at}.includes.${key} must refer to a string in ${at}.options`)
        }
      }
      ;(descriptor as { includes?: Readonly<Record<string, string>> }).includes = includes
    }
    return descriptor
  })
  assertUniqueRouteIds(assignments)
  return descriptors
}

/** Import each plugin with the application's package scope, not PolyRoute's own node_modules. */
export async function loadPluginModules(
  descriptors: readonly PluginDescriptor[],
  projectRoot: string,
  generationRoot?: string,
): Promise<RuntimePlugin[]> {
  const validated = validatePluginDescriptors(descriptors)
  const requireFromProject = createRequire(resolve(projectRoot, 'package.json'))
  const plugins: RuntimePlugin[] = []
  for (const descriptor of validated) {
    try {
      const moduleUrl = descriptor.module.startsWith('file:')
        ? descriptor.module
        : descriptor.module.startsWith('polyroute-generation:')
        ? await resolveStagedModule(descriptor.module, generationRoot, descriptor.name)
        : isAbsolute(descriptor.module)
          ? pathToFileURL(descriptor.module).href
          : await resolveProjectModule(requireFromProject, projectRoot, descriptor.module)
      const imported: Record<string, unknown> = await import(/* @vite-ignore */ moduleUrl)
      const exportName = descriptor.export ?? 'default'
      const selected = imported[exportName]
      const plugin = exportName === 'default' && typeof selected !== 'function' && isRecord(selected)
        ? selected.default
        : selected
      if (typeof plugin !== 'function') {
        throw new Error(`export ${JSON.stringify(exportName)} is missing or is not a Fastify plugin function`)
      }
      plugins.push({
        name: descriptor.name,
        plugin: plugin as PolyRoutePlugin,
        ...(descriptor.options === undefined && !descriptor.includes ? {} : {
          options: rewritePluginOptions(descriptor, generationRoot),
        }),
      })
    } catch (cause) {
      throw new Error(`Unable to load Node plugin ${JSON.stringify(descriptor.name)} from ${descriptor.module}: ${(cause as Error).message}`, { cause })
    }
  }
  return plugins
}

async function resolveStagedModule(specifier: string, generationRoot: string | undefined, pluginName: string): Promise<string> {
  if (!generationRoot) throw new Error(`Node plugin ${JSON.stringify(pluginName)} uses a staged module without a generation root`)
  const relativePath = safeRelativePath(specifier.slice('polyroute-generation:'.length), `Node plugin ${JSON.stringify(pluginName)} module`)
  const root = await realpath(generationRoot)
  const filename = await realpath(resolve(root, relativePath))
  const fromRoot = relative(root, filename)
  if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
    throw new Error(`Node plugin ${JSON.stringify(pluginName)} module leaves its generation directory`)
  }
  return pathToFileURL(filename).href
}

async function resolveProjectModule(
  requireFromProject: ReturnType<typeof createRequire>,
  projectRoot: string,
  specifier: string,
): Promise<string> {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return pathToFileURL(requireFromProject.resolve(specifier)).href
  }
  // Let Node resolve package exports, condition order, patterns and package imports.
  // Resolution uses an eval module rooted in the application and never executes the plugin.
  const { stdout } = await executeNode(process.execPath, [
    '--input-type=module', '--eval',
    'process.stdout.write(import.meta.resolve(process.argv[1]))', specifier,
  ], { cwd: projectRoot, windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 })
  return stdout
}
function rewritePluginOptions(descriptor: PluginDescriptor, generationRoot?: string): Record<string, unknown> {
  const options = JSON.parse(JSON.stringify(descriptor.options ?? {})) as Record<string, unknown>
  const includes = descriptor.includes ?? {}
  if (Object.keys(includes).length === 0) return options
  if (!generationRoot) throw new Error(`Node plugin ${JSON.stringify(descriptor.name)} declares includes but no generation root was provided`)
  const root = resolve(generationRoot)
  for (const [optionPath, relativePath] of Object.entries(includes)) {
    const filename = resolve(root, relativePath)
    const fromRoot = relative(root, filename)
    if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
      throw new Error(`Node plugin ${JSON.stringify(descriptor.name)} include ${JSON.stringify(optionPath)} leaves its generation directory`)
    }
    const parts = optionPath.split('.')
    let target = options
    for (const part of parts.slice(0, -1)) {
      const nested = target[part]
      if (!isRecord(nested)) {
        throw new Error(`Node plugin ${JSON.stringify(descriptor.name)} include ${JSON.stringify(optionPath)} does not refer to an options object`)
      }
      target = nested
    }
    target[parts.at(-1)!] = filename
  }
  return options
}

function optionPathExists(options: unknown, optionPath: string): boolean {
  if (!isRecord(options)) return false
  let target: unknown = options
  for (const part of optionPath.split('.')) {
    if (!isRecord(target) || !Object.hasOwn(target, part)) return false
    target = target[part]
  }
  return typeof target === 'string'
}

function validRoutePath(value: unknown, at: string): string {
  const path = nonBlank(value, at)
  const fail = (reason: string): never => { throw new Error(`${at} is invalid: ${reason}`) }
  if (!path.startsWith('/') || path.startsWith('//')) fail('expected one leading slash')
  if (path.includes('\\') || /%2f|%5c|[\x00-\x1f\x7f?#]/i.test(path)) fail('contains an unsupported character')
  const segments = path === '/' ? [] : path.slice(1, path.endsWith('/') ? -1 : undefined).split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) fail('empty and traversal segments are not supported')
  const wildcard = segments.indexOf('*')
  if (wildcard >= 0 && wildcard !== segments.length - 1) fail('wildcard must be the final segment')
  const params = new Set<string>()
  for (const segment of segments) {
    if (segment === '*') continue
    if (segment.startsWith(':')) {
      const name = segment.slice(1)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail('parameters must use :name identifiers')
      if (params.has(name)) fail(`duplicate parameter ${JSON.stringify(name)}`)
      params.add(name)
    } else if (segment.includes(':') || segment.includes('*')) {
      fail('parameters and wildcard must occupy a full segment')
    }
  }
  return path
}

function safeRelativePath(value: unknown, at: string): string {
  const path = nonBlank(value, at)
  if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new Error(`${at} must be a relative forward-slash path`)
  }
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${at} must not contain empty or traversal segments`)
  }
  return path
}

function jsonObject(value: unknown, at: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${at} must be a JSON object`)
  assertJson(value, at, new Set())
  return value
}

function assertJson(value: unknown, at: string, seen: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (typeof value !== 'object') throw new Error(`${at} must contain only JSON-serializable values`)
  if (seen.has(value)) throw new Error(`${at} must not contain circular values`)
  seen.add(value)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJson(item, `${at}[${index}]`, seen))
  } else {
    if (!isRecord(value)) throw new Error(`${at} must contain only plain JSON objects`)
    for (const [key, item] of Object.entries(value)) assertJson(item, `${at}.${key}`, seen)
  }
  seen.delete(value)
}

function nonBlank(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${at} must be a non-empty string`)
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], at: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${at}.${key} is unexpected`)
}
