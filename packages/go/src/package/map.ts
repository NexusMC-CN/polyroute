import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGoBuildId, prepareGoStagingDirectory, validateGoBuildId } from './staging.js'

const exec = promisify(execFile)
const readGoImports = fileURLToPath(new URL('../../templates/go-inspect/main.go', import.meta.url))
const goMetaPackages = new Set(['std', 'cmd', 'tool', 'work', 'all'])

interface ModuleContext {
  moduleRoot: string
  modulePath: string
}

function safeDirectorySegment(segment: string): boolean {
  // Reject Windows drive/stream syntax and names that can alias a different path.
  return segment !== '' && !/[<>:"\\|?*\u0000-\u001f]/.test(segment) &&
    !/[. ]$/.test(segment) && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)
}

export function isGoImportPath(path: string): boolean {
  // Match the path syntax checked by Go's module.CheckImportPath.
  return !path.startsWith('-') && path.split('/').every((segment) => {
    const [basename = ''] = segment.split('.', 1)
    return /^[a-zA-Z0-9_.~+-]+$/.test(segment) &&
      safeDirectorySegment(segment) && !/~[0-9]+$/.test(basename)
  })
}

async function pathEntry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function checkDirectories(
  moduleRoot: string,
  segments: string[],
  errorMessage: string,
  allowMissing = false,
): Promise<void> {
  let current = moduleRoot
  for (const segment of segments) {
    current = join(current, segment)
    const entry = await pathEntry(current)
    if (!entry && allowMissing) return
    if (!entry?.isDirectory() || await pathEntry(join(current, 'go.mod'))) {
      throw new Error(errorMessage + ': ' + current)
    }
  }
}

async function readPackageFiles(source: string, segments: string[] = []): Promise<string[]> {
  const entries = await readdir(join(source, ...segments), { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const child = [...segments, entry.name]
    if (entry.isDirectory()) {
      files.push(...await readPackageFiles(source, child))
    } else if (!entry.isFile()) {
      throw new Error('Unsupported route package entry: ' + child.join('/'))
    } else if (entry.name === 'go.mod' || entry.name === 'go.work') {
      throw new Error('Nested module or workspace in Go route package: ' + child.join('/'))
    } else if (entry.name.endsWith('.go') && segments.length > 0) {
      throw new Error('Route subpackages are unsupported: ' + child.join('/'))
    } else if (!entry.name.endsWith('_test.go')) {
      files.push(child.join('/'))
    }
  }
  return files
}

function allowedRoot(modulePath: string, imports: Record<string, string[]>): string {
  let root = ''
  for (const [source, paths] of Object.entries(imports)) {
    for (const path of paths) {
      if (path === 'C') continue
      if (!isGoImportPath(path) || goMetaPackages.has(path)) {
        throw new Error('Unsupported Go import path ' + path + ': ' + source)
      }
      if (!path.startsWith(modulePath + '/')) continue
      const segments = path.slice(modulePath.length + 1).split('/')
      const internal = segments.lastIndexOf('internal')
      if (internal < 0) continue
      const candidate = segments.slice(0, internal).join('/')
      if (root === '' || candidate.startsWith(root + '/')) {
        root = candidate
      } else if (candidate !== '' && root !== candidate && !root.startsWith(candidate + '/')) {
        throw new Error('Disjoint Go internal roots: ' + root + ', ' + candidate)
      }
    }
  }
  return root
}

async function planPackage({ moduleRoot, modulePath }: ModuleContext, sourceDir: string, routePath: string, goPackageKey: string, buildId: string) {
  const sourceSegments = sourceDir.split('/')
  if (!sourceSegments.every(safeDirectorySegment)) {
    throw new Error('Unsafe route source path: ' + sourceDir)
  }
  await checkDirectories(moduleRoot, sourceSegments, 'Unsafe route source directory')
  const source = join(moduleRoot, ...sourceSegments)
  const files = await readPackageFiles(source)
  const goFiles = files.filter((file) => file.endsWith('.go'))
  if (goFiles.length === 0) throw new Error('No Go source files in route package: ' + sourceDir)
  const inspection = await inspectGoFiles(moduleRoot, goFiles.map((file) => join(source, file)), routePath)
  if (inspection.imports[routePath]?.includes('C')) {
    const enabled = await exec('go', ['env', 'CGO_ENABLED'], { cwd: moduleRoot, env: { ...process.env, GOTOOLCHAIN: 'local' }, windowsHide: true, timeout: 10000 })
    if (enabled.stdout.trim() !== '1') throw new Error('cgo route requires CGO_ENABLED=1: ' + routePath)
  }
  const root = allowedRoot(modulePath, inspection.imports)
  const rootSegments = root === '' ? [] : root.split('/')
  if (rootSegments.some((segment) => segment.startsWith('.'))) {
    throw new Error('Unsafe generated Go package path: ' + root)
  }
  const generatedParent = [...rootSegments, 'polyroute_generated', 'staging', buildId, 'routes']
  await checkDirectories(moduleRoot, rootSegments, 'Unsafe generated Go package directory')
  await checkDirectories(moduleRoot, generatedParent, 'Unsafe generated Go package directory', true)
  const relativePackageDir = [...generatedParent, goPackageKey]
  const packageDir = join(moduleRoot, ...relativePackageDir)
  if (await pathEntry(packageDir)) throw new Error('Go package target already exists: ' + packageDir)
  const importPath = [modulePath, ...relativePackageDir].join('/')
  const stagingRoot = join(moduleRoot, ...rootSegments)
  const stagingDirectory = join(stagingRoot, 'polyroute_generated', 'staging', buildId)
  return { source, files, inspection, stagingRoot, result: { goPackageKey, packageDir, importPath, stagingDirectory } }
}

async function writePackage(plan: Awaited<ReturnType<typeof planPackage>>, created: string[]) {
  const { source, files, result: { packageDir } } = plan
  await mkdir(dirname(packageDir), { recursive: true })
  await mkdir(packageDir)
  created.push(packageDir)
  for (const file of files) {
    const destination = join(packageDir, file)
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(join(source, file), destination)
  }
}

export interface GoRouteSource {
  routeId: string
  sourcePath: string
}

export interface MappedGoRoutePackage {
  routeId: string
  moduleRoot: string
  modulePath: string
  packageName: string
  importPath: string
  goPackageKey: string
  packageDir: string
  stagingDirectory: string
  destination: string
  packageDigest: string
}

interface GoInspection {
  packageName: string
  imports: Record<string, string[]>
  methods: string[]
}

async function routeModule(projectRoot: string, sourcePath: string) {
  if (!sourcePath || isAbsolute(sourcePath) || sourcePath.split(/[\\/]/).some((part) => !safeDirectorySegment(part))) {
    throw new Error('Unsafe route source path: ' + sourcePath)
  }
  const root = await realpath(projectRoot)
  const sourceAbsolute = join(root, ...sourcePath.split(/[\\/]/))
  const sourceDir = dirname(sourceAbsolute)
  const actual = await realpath(sourceAbsolute)
  const projectRelative = relative(root, actual)
  if (projectRelative === '..' || projectRelative.startsWith('..' + sep) || isAbsolute(projectRelative)) {
    throw new Error('Unsafe route source outside project root: ' + sourcePath)
  }
  const { stdout } = await exec('go', ['list', '-m', '-f', '{{.Dir}}|{{.Path}}'], {
    cwd: sourceDir,
    env: { ...process.env, GOOS: '', GOARCH: '', GOFLAGS: '', GOTOOLCHAIN: 'local' },
    timeout: 100_000,
    windowsHide: true,
  })
  const [moduleRoot, modulePath] = stdout.trim().split('|')
  if (!moduleRoot || !modulePath || !isGoImportPath(modulePath)) {
    throw new Error('Unable to determine a valid Go module for route: ' + sourcePath)
  }
  const module = await realpath(moduleRoot)
  const moduleRelativeSource = relative(module, join(root, ...sourcePath.split(/[\\/]/)))
  if (moduleRelativeSource === '..' || moduleRelativeSource.startsWith('..' + sep) || isAbsolute(moduleRelativeSource)) {
    throw new Error('Unsafe route source outside Go module: ' + sourcePath)
  }
  return { moduleRoot: module, modulePath, sourceDir: dirname(moduleRelativeSource).split(sep).join('/') }
}

async function inspectGoFiles(moduleRoot: string, files: string[], routeFile: string): Promise<GoInspection> {
  const { stdout } = await exec('go', ['run', readGoImports, '--', ...files, routeFile], {
    cwd: moduleRoot,
    env: { ...process.env, GOOS: '', GOARCH: '', GOFLAGS: '', GOTOOLCHAIN: 'local', GOWORK: 'off' },
    timeout: 100_000,
    windowsHide: true,
  })
  const parsed = JSON.parse(stdout) as { packageName: string; imports: Record<string, string[]>; methods: string[] }
  return { packageName: parsed.packageName, imports: parsed.imports, methods: parsed.methods }
}

async function packageFingerprint(projectRoot: string, moduleRoot: string, source: string, files: string[]): Promise<string> {
  const rootManifest = await readFile(join(moduleRoot, 'go.mod'), 'utf8')
  const modulePath = /^module\s+(\S+)/m.exec(rootManifest)?.[1]
  if (!modulePath || !isGoImportPath(modulePath)) throw new Error('Unable to read valid module path from go.mod')
  const hash = createHash('sha256')
  const modules = new Map<string, string>([[modulePath, moduleRoot]])
  const replacePaths = new Map<string, string>()
  const modulePattern = /^module\s+(\S+)/m
  const replacePattern = /^[\t ]*(?:replace[\t ]+)?(\S+)(?:[\t ]+[^=\s]+)?[\t ]+=>[\t ]+("[^"]+"|\S+)[\t ]*(?:\/\/.*)?$/gm
  const sourcePackages = new Set<string>()
  async function registerModule(directory: string) {
    let source: string
    try { source = await readFile(join(directory, 'go.mod'), 'utf8') } catch { return }
    const path = modulePattern.exec(source)?.[1]
    if (!path) return
    modules.set(path, directory)
    hash.update(relative(projectRoot, directory).split(sep).join('/'))
    hash.update(source)
    hash.update(await readFile(join(directory, 'go.sum')).catch(() => Buffer.alloc(0)))
    registerReplacements(source, directory)
  }
  function registerReplacements(contents: string, directory: string) {
    for (const [, path, target] of contents.matchAll(replacePattern)) {
      const unquoted = target!.startsWith('"') ? JSON.parse(target!) as string : target!
      if (isAbsolute(unquoted) || /^\.{1,2}(?:[\\/]|$)/.test(unquoted)) {
        replacePaths.set(path!, resolve(directory, unquoted))
      }
    }
  }
  await registerModule(moduleRoot)
  const workspaces: string[] = []
  let ancestor = moduleRoot
  while (true) {
    const workspacePath = join(ancestor, 'go.work')
    try {
      const workspace = await readFile(workspacePath, 'utf8')
      workspaces.push(workspacePath)
      const usePattern = /^\s*(?:use\s+)?(\.[^\s)]+|\.{1,2}[\\/][^\s)]+|[A-Za-z]:[\\/][^\s)]+)\s*$/gm
      for (const match of workspace.matchAll(usePattern)) await registerModule(join(ancestor, match[1]!))
      registerReplacements(workspace, ancestor)
    } catch { /* no workspace file at this ancestor */ }
    const parent = dirname(ancestor)
    if (parent === ancestor || relative(projectRoot, parent).startsWith('..')) break
    ancestor = parent
  }
  for (const path of workspaces) {
    hash.update(relative(projectRoot, path).split(sep).join('/'))
    hash.update(await readFile(path))
    hash.update(await readFile(path + '.sum').catch(() => Buffer.alloc(0)))
  }
  hash.update(rootManifest)
  hash.update(await readFile(join(moduleRoot, 'go.sum')).catch(() => Buffer.alloc(0)))
  const visited = new Set<string>()
  const localImports = new Set<string>()
  function collectImports(content: string) {
    for (const block of content.matchAll(/^\s*import[\t ]*(?:\(([\s\S]*?)\)|(?:[.\w]+[\t ]+)?(["\x60])([^\r\n]*?)\2)/gm)) {
      if (block[3]) localImports.add(block[3])
      if (block[1]) for (const item of block[1].matchAll(/(["\x60])([^"\x60\r\n]+)\1/g)) localImports.add(item[2]!)
    }
  }
  async function hashDirectory(directory: string) {
    const canonical = await realpath(directory)
    if (visited.has(canonical)) return
    visited.add(canonical)
    const children = await readdir(canonical, { withFileTypes: true })
    const contentByName = new Map<string, string>()
    for (const entry of children.filter((item) => item.isFile() && item.name.endsWith('.go') && !item.name.endsWith('_test.go'))) {
      const content = await readFile(join(canonical, entry.name), 'utf8')
      contentByName.set(entry.name, content)
      collectImports(content)
    }
    const patterns = [...contentByName.values()].flatMap((content) => [...content.matchAll(/^[\t ]*\/\/go:embed[\t ]+([^\r\n]+)/gm)]
      .flatMap((match) => match[1]!.match(/"(?:\\.|[^"\\])*"|\x60[^\x60]*\x60|\S+/g) ?? [])
      .map((pattern) => pattern.startsWith('"') ? JSON.parse(pattern) as string : pattern.replace(/^\x60|\x60$/g, '')))
    const packageFiles = await listFingerprintFiles(canonical, true)
    for (const filename of packageFiles) {
      if (localImports.has('C') && !filename.endsWith('_test.go')
        || /\.(?:go|c|cc|cpp|cxx|h|hh|hpp|hxx|m|mm|f|F|f90|s|S|syso)$/.test(filename) && !filename.endsWith('_test.go')
        || patterns.some((pattern) => embedMatches(filename, pattern))) {
        const path = join(canonical, filename)
        hash.update(JSON.stringify([relative(projectRoot, path).split(sep).join('/'), createHash('sha256').update(await readFile(path)).digest('hex')]))
      }
    }
  }
  hash.update(relative(projectRoot, source).split(sep).join('/'))
  await hashDirectory(source)
  const expandedModules = new Set<string>()
  while (true) {
    const pending = [...localImports].filter((item) => !expandedModules.has(item)).sort()
    if (pending.length === 0) break
    let progressed = false
    for (const importPath of pending) {
      expandedModules.add(importPath)
      const owner = [...new Set([...modules.keys(), ...replacePaths.keys()])].sort((left, right) => right.length - left.length)
        .find((path) => importPath === path || importPath.startsWith(path + '/'))
      let directory: string | undefined
      if (owner) directory = join(replacePaths.get(owner) ?? modules.get(owner)!, ...importPath.slice(owner.length).split('/').filter(Boolean))
      if (!directory) continue
      try {
        await hashDirectory(directory)
        sourcePackages.add(importPath)
        progressed = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (!progressed) break
  }
  for (const module of [...modules.keys()].sort()) hash.update(module)
  for (const imported of [...sourcePackages].sort()) hash.update(imported)
  for (const replacement of [...replacePaths].sort(([left], [right]) => left.localeCompare(right))) {
    hash.update(replacement[0])
    hash.update(relative(projectRoot, replacement[1]).split(sep).join('/'))
  }
  return hash.digest('hex')
}

async function listFingerprintFiles(directory: string, recursive: boolean): Promise<string[]> {
  const files: string[] = []
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isFile()) files.push(entry.name)
    else if (recursive && entry.isDirectory() && !['.git', '.polyroute', 'polyroute_generated', 'node_modules'].includes(entry.name)) {
      for (const nested of await listFingerprintFiles(join(directory, entry.name), true)) files.push(entry.name + '/' + nested)
    }
  }
  return files
}

function embedMatches(file: string, pattern: string): boolean {
  const all = pattern.startsWith('all:')
  const glob = all ? pattern.slice(4) : pattern
  if (posix.matchesGlob(file, glob)) return true
  const parts = file.split('/')
  return parts.some((_, depth) => depth > 0 && posix.matchesGlob(parts.slice(0, depth).join('/'), glob)
    && (all || parts.slice(depth).every((part) => !/^[._]/.test(part))))
}

async function rootGoModule(projectRoot: string, sourcePath: string) {
  if (!sourcePath || isAbsolute(sourcePath) || sourcePath.split(/[\\/]/).some((part) => !safeDirectorySegment(part))) {
    throw new Error('Unsafe route source path: ' + sourcePath)
  }
  const root = await realpath(projectRoot)
  const source = await realpath(join(root, ...sourcePath.split(/[\\/]/)))
  const projectRelative = relative(root, source)
  if (projectRelative === '..' || projectRelative.startsWith('..' + sep) || isAbsolute(projectRelative)) {
    throw new Error('Unsafe route source outside project root: ' + sourcePath)
  }
  let current = dirname(source)
  while (true) {
    try {
      const manifest = await readFile(join(current, 'go.mod'), 'utf8')
      const modulePath = /^module\s+(\S+)/m.exec(manifest)?.[1]
      if (!modulePath || !isGoImportPath(modulePath)) throw new Error('Unsupported Go module path: ' + modulePath)
      return { root, source, moduleRoot: current, modulePath, sourceDir: relative(current, dirname(source)).split(sep).join('/') }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (current === root) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new Error('Unable to determine a valid Go module for route: ' + sourcePath)
}
export async function removeGeneratedDirectories(root: string, paths: string[]) {
  root = await realpath(root)
  for (const path of paths) {
    const directory = await realpath(path)
    const within = relative(root, directory)
    if (within === '' || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)
      || !within.split(sep).includes('polyroute_generated')) throw new Error('Unsafe generated Go package cleanup: ' + directory)
    await rm(directory, { recursive: true, force: true })
  }
}

/** Discover the owning module and project one Go route package into its valid internal-aware location. */
export async function mapGoRoutePackages(projectRoot: string, routes: readonly GoRouteSource[], buildId = createGoBuildId()): Promise<MappedGoRoutePackage[]> {
  validateGoBuildId(buildId)
  if (!isAbsolute(projectRoot) || !(await pathEntry(projectRoot))?.isDirectory()) {
    throw new Error('Unsafe project directory: ' + projectRoot)
  }
  const keyOwners = new Map<string, string>()
  const plans: Array<{ routeId: string; module: ModuleContext; plan: Awaited<ReturnType<typeof planPackage>>; packageDigest: string }> = []
  const routesById = new Map(routes.map((route) => [route.routeId, route]))
  if (routesById.size !== routes.length) {
    const ids = routes.map((route) => route.routeId)
    if (new Set(ids).size !== new Set(routes.map(({ routeId, sourcePath }) => `${routeId}\0${sourcePath}`)).size) {
      throw new Error('Go routes sharing a Route ID must use the same source package')
    }
  }
  for (const route of routesById.values()) {
    const key = 'route_' + createHash('sha256').update(route.routeId).digest('hex').slice(0, 16)
    const owner = keyOwners.get(key)
    if (owner !== undefined) throw new Error(`Go package key collision: ${owner} and ${route.routeId} map to ${key}`)
    keyOwners.set(key, route.routeId)
    const discovered = await routeModule(projectRoot, route.sourcePath)
    const routePath = join(await realpath(projectRoot), ...route.sourcePath.split(/[\\/]/))
    const planned = await planPackage(discovered, discovered.sourceDir, routePath, key, buildId)
    const packageFiles = planned.files.filter((file) => file.endsWith('.go')).map((file) => join(planned.source, file))
    if (!packageFiles.includes(routePath)) throw new Error(`Route source is not in the mapped Go package: ${route.sourcePath}`)
    const packageDigest = await packageFingerprint(projectRoot, discovered.moduleRoot, planned.source, planned.files)
    plans.push({ routeId: route.routeId, module: discovered, plan: planned, packageDigest })
  }
  const created: string[] = []
  const owned = new Set<string>()
  try {
    for (const { plan } of plans) {
      if (!owned.has(plan.result.stagingDirectory)) {
        const directory = await prepareGoStagingDirectory(plan.stagingRoot, buildId)
        owned.add(directory)
      }
      await writePackage(plan, created)
    }
  } catch (error) {
    await removeGeneratedDirectories(await realpath(projectRoot), [...owned])
    throw error
  }
  return plans.map(({ routeId, module, plan, packageDigest }) => ({
    routeId, ...module, ...plan.result,
    packageName: plan.inspection.packageName, destination: plan.result.packageDir, packageDigest,
  }))
}

/** Inspect module ownership and compile inputs without writing projected packages. */
export async function inspectGoRoutePackages(projectRoot: string, routes: readonly GoRouteSource[]) {
  const modules = new Map<string, { routeId: string; sourcePath: string; moduleRoot: string }>()
  for (const route of routes) {
    const discovered = await rootGoModule(projectRoot, route.sourcePath)
    const existing = modules.get(route.routeId)
    if (existing && existing.sourcePath !== route.sourcePath) throw new Error(`Go routes sharing Route ID ${route.routeId} must use one source package`)
    modules.set(route.routeId, { routeId: route.routeId, sourcePath: route.sourcePath, moduleRoot: discovered.moduleRoot })
  }
  return [...modules.values()]
}

export async function getGoRoutePackageFingerprints(projectRoot: string, routes: readonly GoRouteSource[]) {
  const unique = new Map<string, { routeId: string; modulePath: string; sourcePath: string; packageDigest: string }>()
  for (const route of routes) {
    const existing = unique.get(route.routeId)
    if (existing && existing.sourcePath !== route.sourcePath) throw new Error(`Go routes sharing Route ID ${route.routeId} must use one source package`)
    if (existing) continue
    const discovered = await rootGoModule(projectRoot, route.sourcePath)
    const source = join(discovered.moduleRoot, discovered.sourceDir)
    const files = await readPackageFiles(source)
    unique.set(route.routeId, {
      routeId: route.routeId,
      modulePath: discovered.modulePath,
      sourcePath: route.sourcePath,
      packageDigest: await packageFingerprint(projectRoot, discovered.moduleRoot, source, files),
    })
  }
  return [...unique.values()]
}

export async function mapGoRoutePackage(projectRoot: string, route: GoRouteSource): Promise<MappedGoRoutePackage> {
  const [mapped] = await mapGoRoutePackages(projectRoot, [route])
  if (!mapped) throw new Error('Expected one mapped Go route package')
  return mapped
}

/** Return HTTP method exports with the exact `func METHOD(http.ResponseWriter, *http.Request)` signature. */
export async function readGoRouteMethods(projectRoot: string, sourcePath: string): Promise<string[]> {
  const discovered = await routeModule(projectRoot, sourcePath)
  const sourceFile = join(await realpath(projectRoot), ...sourcePath.split(/[\\/]/))
  const packageFiles = (await readPackageFiles(join(discovered.moduleRoot, discovered.sourceDir)))
    .filter((file) => file.endsWith('.go') && !file.endsWith('_test.go'))
    .map((file) => join(discovered.moduleRoot, discovered.sourceDir, ...file.split('/')))
  const inspection = await inspectGoFiles(discovered.moduleRoot, packageFiles, sourceFile)
  return inspection.methods
}
