import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep, dirname, basename } from 'node:path'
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
} from '@nexusmc/polyroute-core'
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

function rescriptModuleName(filename: string): string | undefined {
  return filename.slice(0, -'.res'.length).replace(/^./, (first) => first.toUpperCase())
}

function validateRescriptFilenames(files: readonly WalkFile[]): Map<string, string> {
  const routes = files.filter(({ name }) => name.startsWith('route') && name.endsWith('.res'))
  const routeModuleBySource = new Map<string, string>()
  const modules = new Map<string, string>()
  for (const file of routes) {
    const match = /^route_([A-Z][A-Za-z0-9_]*)\.res$/.exec(file.name)
    if (!match) {
      throw new Error(`${file.source}: preview requires route_<UniqueModuleName>.res with an uppercase module name`)
    }
    const uniqueName = match[1]!
    const compilerName = rescriptModuleName(file.name)!
    const prior = modules.get(compilerName)
    if (prior) throw new Error(`ReScript route module ${uniqueName} conflicts between ${JSON.stringify(prior)} and ${JSON.stringify(file.source)}`)
    modules.set(compilerName, file.source)
    routeModuleBySource.set(file.source, uniqueName)
  }
  for (const route of routes) {
    const routeName = routeModuleBySource.get(route.source)!
    const routeCompilerName = rescriptModuleName(route.name)!
    for (const file of files) {
      if (!file.name.endsWith('.res') || file.source === route.source) continue
      const existingName = rescriptModuleName(basename(file.name))!
      if (existingName === routeName || existingName === routeCompilerName) {
        throw new Error(`${route.source}: ReScript module ${routeName} is not unique; conflicts with ${file.source}`)
      }
    }
  }
  return routeModuleBySource
}

async function mapRoute(
  file: WalkFile,
  routeRoot: string,
  namespace: string,
  routeParams: boolean,
  prefix: string,
): Promise<DiscoveredRoute> {
  const source = normalizeSourcePath(file.source)
  const relativeDirectory = relative(routeRoot, dirname(file.absolutePath)).split(sep).join('/')
  let parsedPath: string
  try {
    parsedPath = parseRouteDirectory(relativeDirectory === '.' ? '' : relativeDirectory, { routeParams }).path
  } catch (error) {
    sourceError(source, error)
  }
  const sourceContents = await readFile(file.absolutePath, 'utf8')
  let discovered: SourceRoute
  try {
    if (file.name === 'route.ts') discovered = scanTypeScriptRoute(source, sourceContents)
    else if (file.name === 'route.go') discovered = scanGoRoute(source, sourceContents)
    else discovered = scanRescriptRoute(source, sourceContents)
  } catch (error) {
    sourceError(source, error)
  }
  return {
    ...discovered,
    id: deriveRouteId({ namespace, language: discovered.language, sourceFile: source }),
    path: prefix ? prefix + (parsedPath === '/' ? '' : parsedPath) : parsedPath,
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
  const rescriptModules = validateRescriptFilenames(routeFiles)
  const selected = routeFiles.filter(({ name }) => name === 'route.ts' || name === 'route.go' || (name.startsWith('route') && name.endsWith('.res')))
  const routes = (await Promise.all(selected.map((file) => mapRoute(file, routeRoot, namespace, routeParams, prefix))))
    .sort((a, b) => compareRouteSpecificity(a, b) || a.source.localeCompare(b.source, 'en'))
  assertUniqueRouteIds(routes.map(({ id, source, language }) => ({ id, sourceFile: source, language })))
  const conflicts = validateRouteSet(routes.map(({ id, path, methods, source, language }) => ({
    id, path, methods, source, runtime: language === 'go' ? 'go' : 'node',
  })))
  if (conflicts.length > 0) {
    const conflict = conflicts[0]!
    throw new Error(`${conflict.method} ${conflict.canonicalPath} route collision between ${JSON.stringify(conflict.sources[0])} and ${JSON.stringify(conflict.sources[1])}`)
  }
  for (const route of routes) {
    if (route.language === 'rescript' && !rescriptModules.has(route.source)) {
      throw new Error(`${route.source}: ReScript route module name could not be validated`)
    }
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
