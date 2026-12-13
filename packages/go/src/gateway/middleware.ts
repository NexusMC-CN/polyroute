import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isGoImportPath } from '../package/map.js'
import { resolveGatewayLimits, type GatewayLimits } from './limits.js'
import { executeReadOnlyGo, resolveGoBuildContext, type GoBuildContext } from './module.js'
import { resolveGatewayBridge, type GatewayBridge } from './bridge.js'


export interface GatewayMiddleware { package: string; function: string }
export interface GatewayOptions extends GatewayLimits { middleware?: readonly GatewayMiddleware[]; bridge?: GatewayBridge }

export function resolveGatewayOptions(value: unknown = {}): Required<GatewayLimits> & { middleware: readonly GatewayMiddleware[]; bridge?: Required<GatewayBridge> } {
  const limits = resolveGatewayLimits(value)
  const middleware = (value as GatewayOptions).middleware ?? []
  if ((value as GatewayOptions).middleware === null || !Array.isArray(middleware)) throw new Error('Gateway middleware must be an array')
  const bridge = resolveGatewayBridge((value as GatewayOptions).bridge)
  return { ...limits, ...(bridge ? { bridge } : {}), middleware: middleware.map((item: unknown) => {
    const entry = item as GatewayMiddleware | null
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.package !== 'string' || !isGoImportPath(entry.package)
      || ['std', 'cmd', 'tool', 'work', 'all'].includes(entry.package)
      || typeof entry.function !== 'string' || !/^[A-Z][A-Za-z0-9_]*$/.test(entry.function)) {
      throw new Error('Gateway middleware requires a valid Go package import path and exported function name')
    }
    return { package: entry.package, function: entry.function }
  }) }
}

interface GoModule { Path: string; GoMod?: string; Version?: string; Replace?: GoModule }
interface GoPackage {
  ImportPath: string
  Dir: string
  Standard?: boolean
  GoFiles?: string[]
  IgnoredGoFiles?: string[]
  CgoFiles?: string[]
  CFiles?: string[]
  CXXFiles?: string[]
  MFiles?: string[]
  FFiles?: string[]
  SFiles?: string[]
  SysoFiles?: string[]
  HFiles?: string[]
  EmbedFiles?: string[]
  Module?: GoModule
}

function parsePackages(source: string): GoPackage[] {
  const packages: GoPackage[] = []
  let depth = 0, start = 0, quoted = false, escaped = false
  for (let index = 0; index < source.length; index++) {
    const character = source[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') quoted = false
    } else if (character === '"') quoted = true
    else if (character === '{') { if (depth++ === 0) start = index }
    else if (character === '}' && --depth === 0) packages.push(JSON.parse(source.slice(start, index + 1)) as GoPackage)
  }
  if (depth !== 0 || quoted || packages.length === 0) throw new Error('Invalid Go middleware package metadata')
  return packages
}

async function rejectSymlinks(projectRoot: string, path: string) {
  const inside = relative(projectRoot, path)
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return
  let current = projectRoot
  for (const segment of inside.split(sep).filter(Boolean)) {
    current = join(current, segment)
    if ((await lstat(current)).isSymbolicLink()) throw new Error('Go middleware dependency contains a symlink: ' + current)
  }
}

/** Native includes may use arbitrary extensions or nested directories that
 * go list omits. Keep every regular package resource in the native identity. */
async function nativePackageFiles(directory: string, prefix = ''): Promise<string[]> {
  const files: string[] = []
  const entries = await readdir(join(directory, prefix), { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = prefix ? prefix + '/' + entry.name : entry.name
    if (entry.isSymbolicLink()) throw new Error('Go native dependency contains a symlink: ' + join(directory, file))
    if (entry.isDirectory()) {
      if (!['.git', '.polyroute', 'polyroute_generated', 'node_modules'].includes(entry.name)) files.push(...await nativePackageFiles(directory, file))
    } else if (entry.isFile() && !entry.name.endsWith('_test.go')) files.push(file)
    else if (!entry.isFile()) throw new Error('Unsupported Go native dependency entry: ' + join(directory, file))
  }
  return files
}

/** Resolve the actual Go build closure before creating staging directories. */
export async function inspectGatewayMiddleware(projectRoot: string, hostModule: string, middleware: readonly GatewayMiddleware[], goFlags?: string, buildContext?: GoBuildContext) {
  if (middleware.length === 0) return { root: hostModule, digest: '' }
  const root = await realpath(projectRoot)
  const moduleFile = await readFile(join(hostModule, 'go.mod'), 'utf8')
  const modulePath = /^module\s+(\S+)/m.exec(moduleFile)?.[1]
  if (!modulePath) throw new Error('Cannot determine Gateway middleware host module')
  let importRoot = modulePath
  for (const entry of middleware) {
    const segments = entry.package.split('/')
    const internal = segments.lastIndexOf('internal')
    if (internal < 0) continue
    const required = segments.slice(0, internal).join('/')
    if (importRoot === required || importRoot.startsWith(required + '/')) continue
    if (required.startsWith(importRoot + '/')) importRoot = required
    else throw new Error('Go middleware internal visibility is incompatible with the Gateway module: ' + entry.package)
  }
  const gatewayRoot = join(hostModule, ...importRoot.slice(modulePath.length).split('/').filter(Boolean))
  await rejectSymlinks(root, gatewayRoot)
  let scope = hostModule
  for (const segment of relative(hostModule, gatewayRoot).split(sep).filter(Boolean)) {
    scope = join(scope, segment)
    const nestedModule = await lstat(join(scope, 'go.mod')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (nestedModule) throw new Error('Gateway middleware internal scope crosses a nested Go module; select its owning goModuleDir: ' + scope)
  }
  const context = buildContext ?? await resolveGoBuildContext(hostModule, goFlags)
  const listed = await executeReadOnlyGo(['list', '-mod=' + context.mode, '-deps', '-json', ...new Set(middleware.map(entry => entry.package))], hostModule, context,
    { timeout: 100_000, maxBuffer: 32 * 1024 * 1024 })
  const packages = parsePackages(listed.stdout).filter(entry => !entry.Standard).sort((a, b) => a.ImportPath.localeCompare(b.ImportPath))
  const hash = createHash('sha256').update(JSON.stringify(middleware))
  const nativeHash = createHash('sha256')
  let hasNativeResources = false
  const metadata = new Map<string, string>()
  for (const pkg of packages) {
    await rejectSymlinks(root, pkg.Dir)
    const nativeFiles = pkg.CgoFiles?.length ? await nativePackageFiles(pkg.Dir) : []
    const nativeSet = new Set(nativeFiles)
    if (nativeFiles.length) hasNativeResources = true
    const files = [...new Set([...pkg.GoFiles ?? [], ...pkg.CgoFiles ?? [], ...pkg.IgnoredGoFiles ?? [], ...pkg.CFiles ?? [], ...pkg.CXXFiles ?? [], ...pkg.MFiles ?? [], ...pkg.FFiles ?? [], ...pkg.SFiles ?? [], ...pkg.SysoFiles ?? [], ...pkg.HFiles ?? [], ...pkg.EmbedFiles ?? [], ...nativeFiles])].sort()
    for (const file of files) {
      const path = join(pkg.Dir, file)
      await rejectSymlinks(root, path)
      const input = JSON.stringify([pkg.ImportPath, file, createHash('sha256').update(await readFile(path)).digest('hex')])
      hash.update(input)
      if (nativeSet.has(file)) nativeHash.update(input)
    }
    for (const mod of [pkg.Module, pkg.Module?.Replace]) {
      if (mod?.GoMod) metadata.set(mod.GoMod, mod.Path + ':' + (mod.Version ?? 'local'))
    }
  }
  const workFile = context.workspace
  if (workFile && workFile !== 'off') metadata.set(workFile, 'go.work')
  if (context.mode === 'vendor') metadata.set(join(context.vendorRoot, 'vendor/modules.txt'), 'vendor/modules.txt')
  for (const [path, label] of [...metadata].sort((a, b) => a[1].localeCompare(b[1]))) {
    hash.update(label).update(await readFile(path))
    const sum = path.endsWith('go.mod') ? join(dirname(path), 'go.sum') : path + '.sum'
    try { hash.update(await readFile(sum)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  // The same context is used by registrar discovery and Gateway compilation.
  // Its private native key never changes the caller's environment or sources.
  context.nativeResourceDigest = hasNativeResources ? nativeHash.digest('hex') : undefined
  return { root: gatewayRoot, digest: hash.digest('hex') }
}
