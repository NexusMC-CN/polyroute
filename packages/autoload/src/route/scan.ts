import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep, dirname } from 'node:path'
import {
  assertUniqueRouteIds,
  compareRouteSpecificity,
  deriveRouteId,
  normalizeSourcePath,
  parseRouteDirectory,
  validateRouteSet,
  type RouteBuildDescriptor,
  type RouteLanguage,
  parseRoutePattern,
} from '@nexusmc-cn/polyroute-core'
import { scanGoRoute } from '../adapters/go.js'
import { scanRescriptRoute } from '../adapters/rescript.js'
import { scanTypeScriptRoute } from '../adapters/typescript.js'
import type { HttpMethod, SourceRoute } from '../adapters/types.js'

const DEFAULT_EXCLUDED_DIRECTORIES = new Set([
  '.git', '.next', '.polyroute', '.rescript', 'node_modules', 'polyroute_generated', 'dist', 'lib', 'build', 'coverage', 'outDir',
])

export interface ScanRoutesOptions {
  prefix?: string
  projectRoot: string
  routesDir?: string
  namespace: string
  excludedDirs?: readonly string[]
  routeParams?: boolean
}

export interface DiscoveredRoute {
  id: string
  path: string
  source: string
  language: Exclude<RouteLanguage, 'plugin'>
  methods: HttpMethod[]
  exports: Partial<Record<HttpMethod, string>>
  packageName?: string
  catchAllParam?: string
}

export interface GoBuildPackage {
  importPath: string
  goPackageKey: string
}

export interface BuildArtifactMappings {
  nodeEntries: ReadonlyMap<string, string>
  goPackages: ReadonlyMap<string, GoBuildPackage>
}

interface WalkFile {
  absolutePath: string
  source: string
  name: string
}

function containedPath(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

function sourceError(source: string, error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  if (message.startsWith(`${source}:`)) throw new Error(message, { cause: error })
  throw new Error(`${source}: ${message}`, { cause: error })
}

function isExcluded(name: string, relativePath: string, excluded: ReadonlySet<string>): boolean {
  return excluded.has(name) || excluded.has(relativePath.replaceAll('\\', '/'))
}

async function walk(root: string, absoluteRoot: string, excluded: ReadonlySet<string>): Promise<WalkFile[]> {
  const rootPath = await realpath(root)
  if (!containedPath(absoluteRoot, rootPath)) throw new Error(`Route source root ${JSON.stringify(root)} resolves outside the project`)
  const collected: WalkFile[] = []
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const absolutePath = resolve(directory, entry.name)
      const relativePath = relative(absoluteRoot, absolutePath).split(sep).join('/')
      if (isExcluded(entry.name, relativePath, excluded)) continue
      const metadata = await lstat(absolutePath)
      if (metadata.isSymbolicLink()) {
        throw new Error(`${relative(absoluteRoot, absolutePath).split(sep).join('/')}: symbolic links are not supported in route source trees`)
      }
      const canonical = await realpath(absolutePath)
      if (!containedPath(absoluteRoot, canonical)) {
        throw new Error(`${relative(absoluteRoot, absolutePath).split(sep).join('/')}: route source resolves outside the project`)
      }
      if (metadata.isDirectory()) await visit(absolutePath)
      else if (metadata.isFile()) collected.push({ absolutePath, source: relative(absoluteRoot, absolutePath).split(sep).join('/'), name: entry.name })
    }
  }
  await visit(rootPath)
  return collected
}

function rescriptModuleName(filename: string): string {
  return filename.slice(0, -'.res'.length).replace(/^./, (first) => first.toUpperCase())
}

function validateRescriptFilenames(files: readonly WalkFile[], routes: readonly DiscoveredRoute[]): void {
  for (const route of routes) {
    if (route.language !== 'rescript') continue
    const routeName = rescriptModuleName(route.source.split('/').at(-1)!)
    for (const file of files) {
      if (!file.name.endsWith('.res') || file.source === route.source) continue
      if (rescriptModuleName(file.name) === routeName) {
        throw new Error(`${route.source}: ReScript module ${routeName} is not unique; conflicts with ${file.source}`)
      }
    }
  }
}

async function mapRoute(
  file: WalkFile,
  routeRoot: string,
  namespace: string,
  routeParams: boolean,
  prefix: string,
  signature?: WalkFile,
): Promise<DiscoveredRoute | undefined> {
  const source = normalizeSourcePath(file.source)
  const sourceContents = await readFile(file.absolutePath, 'utf8')
  const signatureContents = signature ? await readFile(signature.absolutePath, 'utf8') : undefined
  let discovered: SourceRoute | undefined
  try {
    if (file.name.endsWith('.ts')) discovered = scanTypeScriptRoute(source, sourceContents, file.name === 'route.ts')
    else if (file.name === 'route.go') discovered = scanGoRoute(source, sourceContents)
    else discovered = scanRescriptRoute(source, sourceContents, /^route_.*\.res$/.test(file.name), signatureContents)
  } catch (error) {
    sourceError(source, error)
  }
  if (!discovered) return undefined
  const relativeDirectory = relative(routeRoot, dirname(file.absolutePath)).split(sep).join('/')
  let parsedPath: string
  let catchAllParam: string | undefined
  try {
    const parsed = parseRouteDirectory(relativeDirectory === '.' ? '' : relativeDirectory, { routeParams, catchAll: discovered.language === 'go' })
    parsedPath = parsed.path
    const catchAll = parsed.segments.find(segment => segment.kind === 'wildcard')
    if (catchAll?.kind === 'wildcard') catchAllParam = catchAll.name
  } catch (error) {
    sourceError(source, error)
  }
  return {
    ...discovered,
    id: deriveRouteId({ namespace, language: discovered.language, sourceFile: source }),
    path: prefix ? prefix + (parsedPath === '/' ? '' : parsedPath) : parsedPath,
    ...(catchAllParam ? { catchAllParam } : {}),
  }
}

export async function scanRoutes({
  projectRoot,
  routesDir = 'src/routes',
  namespace,
  excludedDirs = [],
  routeParams = false,
  prefix = '',
}: ScanRoutesOptions): Promise<DiscoveredRoute[]> {
  if (typeof prefix !== 'string' || (prefix !== '' && (prefix.endsWith('/') || parseRoutePattern(prefix).segments.some(segment => segment.kind !== 'static')))) throw new Error('Route prefix must be a static URL prefix without a trailing slash')
  if (!namespace.trim()) throw new Error('Route namespace must not be empty')
  if (isAbsolute(routesDir)) throw new Error('routesDir must be relative to projectRoot')
  if (routesDir.replaceAll('\\', '/').split('/').includes('..')) {
    throw new Error(`Route root ${JSON.stringify(routesDir)} resolves outside the project`)
  }
  const absoluteRoot = await realpath(projectRoot)
  const routeRootCandidate = resolve(absoluteRoot, routesDir)
  if (!containedPath(absoluteRoot, routeRootCandidate)) throw new Error(`Route root ${JSON.stringify(routesDir)} resolves outside the project`)
  for (let directory = routeRootCandidate; directory !== absoluteRoot; directory = dirname(directory)) {
    if ((await lstat(directory)).isSymbolicLink()) {
      throw new Error(`${routesDir}: symbolic links are not supported in route source trees`)
    }
  }
  const routeRoot = await realpath(routeRootCandidate)
  if (!containedPath(absoluteRoot, routeRoot)) throw new Error(`Route root ${JSON.stringify(routesDir)} resolves outside the project`)
  const routeFiles = await walk(routeRoot, absoluteRoot, new Set([...DEFAULT_EXCLUDED_DIRECTORIES, ...excludedDirs]))
  const selected = routeFiles.filter(({ name }) => (name.endsWith('.ts') && !name.endsWith('.d.ts')) || name === 'route.go' || name.endsWith('.res'))
  const signatures = new Map(routeFiles.filter(file => file.name.endsWith('.resi')).map(file => [file.source.slice(0, -1), file]))
  const routes = (await Promise.all(selected.map((file) => mapRoute(file, routeRoot, namespace, routeParams, prefix, signatures.get(file.source)))))
    .filter((route): route is DiscoveredRoute => route !== undefined)
    .sort((a, b) => compareRouteSpecificity(a, b) || a.source.localeCompare(b.source, 'en'))
  validateRescriptFilenames(routeFiles, routes)
  assertUniqueRouteIds(routes.map(({ id, source, language }) => ({ id, sourceFile: source, language })))
  const conflicts = validateRouteSet(routes.map(({ id, path, methods, source, language }) => ({
    id, path, methods, source, runtime: language === 'go' ? 'go' : 'node',
  })))
  if (conflicts.length > 0) {
    const conflict = conflicts[0]!
    throw new Error(`${conflict.method} ${conflict.canonicalPath} route collision between ${JSON.stringify(conflict.sources[0])} and ${JSON.stringify(conflict.sources[1])}`)
  }
  return routes.sort(compareRouteSpecificity)
}

export function toBuildDescriptors(routes: readonly DiscoveredRoute[], mappings: BuildArtifactMappings): RouteBuildDescriptor[] {
  return routes.flatMap((route) => route.methods.map((method): RouteBuildDescriptor => {
    if (route.language === 'go') {
      const packageInfo = mappings.goPackages.get(route.source)
      if (!packageInfo) throw new Error(`${route.source}: missing mapped Go package`)
      if (!packageInfo.importPath || !packageInfo.goPackageKey) {
        throw new Error(`${route.source}: mapped Go package is missing importPath or goPackageKey`)
      }
      return {
        id: route.id,
        source: route.source,
        path: route.path,
        method,
        language: 'go',
        runtime: 'go',
        packageName: route.packageName!,
        ...packageInfo,
        handlerKey: `handler_${createHash('sha256').update(JSON.stringify([route.id, method])).digest('hex').slice(0, 16)}`,
        ...(route.catchAllParam ? { catchAllParam: route.catchAllParam } : {}),
      }
    }
    const entry = mappings.nodeEntries.get(route.source)
    if (entry === undefined || entry.trim() === '') throw new Error(`${route.source}: missing actual emitted entry for ${route.language} route`)
    return {
      id: route.id,
      source: route.source,
      path: route.path,
      method,
      language: route.language,
      runtime: 'node',
      entry,
      exportName: route.exports[method]!,
    }
  }))
}
