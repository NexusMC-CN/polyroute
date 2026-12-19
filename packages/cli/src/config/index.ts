import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validatePluginDescriptors, type PluginDescriptor } from '@nexusmc-cn/polyroute-plugin'
import { resolveGatewayOptions, type GatewayOptions } from '@nexusmc-cn/polyroute-go'
import { resolveRouting, type RoutingOptions } from './routing.js'
import { resolveNodeSnapshot, type NodeSnapshotOptions } from './snapshot.js'
import { resolveIngress, type IngressOptions } from './ingress.js'
export type { IngressOptions } from './ingress.js'
export type { NodeSnapshotOptions } from './snapshot.js'
export type { RoutingOptions, FilesystemRouting } from './routing.js'

export interface PolyRouteConfig {
  ingress?: IngressOptions
  nodeSnapshot?: NodeSnapshotOptions
  namespace?: string
  routesDir?: string
  host?: string
  port?: number
  tsconfig?: string
  rescriptConfig?: string
  goModuleDir?: string
  routeParams?: boolean
  plugins?: readonly PluginDescriptor[]
  gateway?: GatewayOptions
  routing?: RoutingOptions
}

export function defineConfig<const Config extends PolyRouteConfig>(config: Config): Config {
  return config
}

export const configNames = ['polyroute.config.js', 'polyroute.config.mjs', 'polyroute.config.ts', 'polyroute.config.json']

/** Deployment policy is consumed only by the stable entry process. */
export function businessConfig(config: Required<PolyRouteConfig>) {
  const { ingress: _ingress, ...business } = config
  return business
}
const defaults = {
  ingress: { trustedProxies: [] },
  nodeSnapshot: { exclude: [] },
  routesDir: 'src/routes',
  host: '127.0.0.1',
  port: 3000,
  tsconfig: 'tsconfig.json',
  rescriptConfig: 'rescript.json',
  goModuleDir: '.',
  routeParams: false,
  plugins: [],
  gateway: {},
  routing: {},
}

export async function readOptionalFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function projectPath(root: string, path: string): string {
  const result = relative(root, path)
  if (isAbsolute(result) || result === '..' || result.startsWith('..' + sep)) {
    throw new Error('Path resolves outside the project: ' + path)
  }
  return result.split(sep).join('/')
}

export async function readConfig(projectRoot: string): Promise<Required<PolyRouteConfig>> {
  const available = []
  for (const name of configNames) {
    const path = join(projectRoot, name)
    if ((await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    }))?.isFile()) available.push(path)
  }
  if (available.length > 1) throw new Error('More than one PolyRoute configuration file exists')
  const packageFile = await readOptionalFile(join(projectRoot, 'package.json'))
  const packageName = packageFile ? (JSON.parse(packageFile.toString('utf8')) as { name?: string }).name : undefined
  const configPath = available[0]
  let value: unknown = {}
  if (configPath !== undefined) {
    const contents = await readFile(configPath)
    if (configPath.endsWith('.json')) value = JSON.parse(contents.toString('utf8'))
    else {
      const url = pathToFileURL(configPath)
      url.searchParams.set('version', createHash('sha256').update(contents).digest('hex'))
      value = (await import(url.href)).default
    }
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('PolyRoute configuration must export an object')
  }
  const config = { namespace: packageName ?? 'app', ...defaults, ...value } as Required<PolyRouteConfig>
  try { config.routing = resolveRouting((value as PolyRouteConfig).routing, value as PolyRouteConfig) }
  catch (error) { throw new Error('Invalid routing configuration: ' + (error as Error).message, { cause: error }) }
  for (const key of ['namespace', 'routesDir', 'host', 'tsconfig', 'rescriptConfig', 'goModuleDir'] as const) {
    if (typeof config[key] !== 'string' || !config[key].trim()) throw new Error('Invalid PolyRoute configuration value: ' + key)
  }
  for (const key of ['routesDir', 'tsconfig', 'rescriptConfig', 'goModuleDir'] as const) {
    if (isAbsolute(config[key]) || /(^|[\\/])\.\.([\\/]|$)/.test(config[key])) {
      throw new Error(key + ' must be relative to the project')
    }
    projectPath(projectRoot, resolve(projectRoot, config[key]))
  }
  validatePort(config.port)
  if (typeof config.routeParams !== 'boolean') throw new Error('Invalid PolyRoute configuration value: routeParams')
  config.plugins = validatePluginDescriptors(config.plugins)
  config.nodeSnapshot = resolveNodeSnapshot((value as PolyRouteConfig).nodeSnapshot)
  config.ingress = resolveIngress((value as PolyRouteConfig).ingress)
  config.gateway = resolveGatewayOptions(config.gateway)
  return config
}

export function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be an integer between 0 and 65535')
}

export function publicAddress(config: Required<PolyRouteConfig>, options: Pick<PolyRouteConfig, 'host' | 'port'>): string {
  const host = options.host ?? config.host
  const port = options.port ?? config.port
  validatePort(port)
  return (host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host) + ':' + port
}
