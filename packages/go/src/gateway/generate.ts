import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { getGoRoutePackageFingerprints, inspectGoRoutePackages, mapGoRoutePackages, readGoRouteMethods, removeGeneratedDirectories, type MappedGoRoutePackage } from '../package/map.js'
import { createGoBuildId, prepareGoStagingDirectory } from '../package/staging.js'
import { resolveGatewayLimits, type GatewayLimits } from './limits.js'

const exec = promisify(execFile)
const templateRoot = fileURLToPath(new URL('../../templates/gateway/', import.meta.url))

export interface GatewayGoRoute {
  id: string
  sourcePath: string
  path: string
  method: string
  handlerKey: string
  handlerExport: string
}

export interface GatewayIdentity {
  gatewayArtifactId: string
  goRegistryId: string
}

export interface GatewayManifest {
  generationId: string
  gatewayArtifactId: string
  goRegistryId: string
  nodeArtifactId: string
  routes: Array<{ id: string; path: string; method: string; runtime: 'go' | 'node'; handlerKey?: string }>
}

export interface BuildGatewayOptions {
  gateway?: GatewayLimits
  projectRoot: string
  outputPath: string
  routes: readonly GatewayGoRoute[]
  goModuleDir?: string
  goToolchainVersion?: string
  goFlags?: string
  manifest?: GatewayManifest
  buildRoot?: string
}

export interface GatewayIdentityOptions {
  gateway?: GatewayLimits
  goModuleDir?: string
  goToolchainVersion?: string
  goFlags?: string
}

export interface BuiltGateway extends GatewayIdentity {
  executablePath: string
  packages: MappedGoRoutePackage[]
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function handlerKey(routeId: string, method: string): string {
  return `handler_${digest(JSON.stringify([routeId, method])).slice(0, 16)}`
}

function identitySource(main: string, control: string, registry: string, registryId: string, buildFingerprint: string): GatewayIdentity {
  const goRegistryId = registryId
  const normalizedMain = main.replace(/const gatewayArtifactID = "[^"]+"/, 'const gatewayArtifactID = "<identity>"')
    .replace(/const goRegistryID = "[^"]+"/, 'const goRegistryID = "<registry>"')
  const gatewayArtifactId = digest(normalizedMain + control + registry.replace(/@@HANDLERS@@/, '<handlers>') + goRegistryId + buildFingerprint)
  return { gatewayArtifactId, goRegistryId }
}

/** Return stable IDs before generation so the CLI can write them into its Manifest. */
export async function identifyGateway(projectRoot: string, routes: readonly GatewayGoRoute[], options: GatewayIdentityOptions | string = {}): Promise<GatewayIdentity> {
  const identityOptions = typeof options === 'string' ? { goModuleDir: options } : options
  const limits = resolveGatewayLimits(identityOptions.gateway)
  const [main, control, registry] = await Promise.all([
    readFile(join(templateRoot, 'main.go'), 'utf8'),
    readFile(join(templateRoot, 'control.go'), 'utf8'),
    readFile(join(templateRoot, 'registry.go'), 'utf8'),
  ])
  const fingerprints = await getGoRoutePackageFingerprints(projectRoot, routes.map((route) => ({ routeId: route.id, sourcePath: route.sourcePath })))
  const registrySource = routes.map((route) => JSON.stringify([route.handlerKey, route.id, route.method, route.path, route.handlerExport])).sort().join('\n')
  const packageSource = fingerprints.map(({ modulePath, sourcePath, packageDigest }) => `${modulePath}:${sourcePath}:${packageDigest}`).sort().join('\n')
  const host = await resolveHostModule(projectRoot, routes, identityOptions.goModuleDir)
  const goMod = await readFile(join(host, 'go.mod'), 'utf8')
  const toolchain = identityOptions.goToolchainVersion ?? /toolchain\s+(\S+)/m.exec(goMod)?.[1] ?? /go\s+(\S+)/m.exec(goMod)?.[1] ?? 'go-toolchain-unspecified'
  const buildFingerprint = [goMod, toolchain, identityOptions.goFlags ?? process.env.GOFLAGS ?? '', 'go build -trimpath -buildvcs=false', JSON.stringify(limits)].join('\0')
  return identitySource(main + 'registry-generator-v1', control, registry, digest(registrySource + packageSource), buildFingerprint)
}

async function resolveHostModule(projectRoot: string, routes: readonly GatewayGoRoute[], goModuleDir?: string) {
  const root = await realpath(projectRoot)
  const modules = await inspectGoRoutePackages(root, routes.map((route) => ({ routeId: route.id, sourcePath: route.sourcePath })))
  if (!goModuleDir && new Set(modules.map(({ moduleRoot }) => moduleRoot)).size > 1) {
    throw new Error('Go routes from multiple modules require goModuleDir to select the Gateway workspace module')
  }
  if (!goModuleDir && modules[0]) return modules[0].moduleRoot
  const cwd = await realpath(resolve(root, goModuleDir ?? '.'))
  const inside = relative(root, cwd)
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
    throw new Error('Gateway Go module must be inside the project')
  }
  if (!(await lstat(join(cwd, 'go.mod'))).isFile()) throw new Error('Gateway Go module must contain go.mod')
  return cwd
}

function registrySource(routes: readonly GatewayGoRoute[], packages: readonly MappedGoRoutePackage[]) {
  const ordered = [...routes].sort((a, b) => a.handlerKey.localeCompare(b.handlerKey))
  const packageByRoute = new Map(packages.map((item) => [item.routeId, item]))
  const imports = new Map<string, string>()
  for (const route of routes) {
    const mapped = packageByRoute.get(route.id)
    if (!mapped) throw new Error(`No mapped Go package for route ${route.id}`)
    imports.set(mapped.importPath, `routepkg_${mapped.goPackageKey} ${JSON.stringify(mapped.importPath)}`)
  }
  const importBlock = [...imports.values()].sort().map((entry) => `\t${entry}`).join('\n')
  const handlers = ordered.map((route) => {
    const mapped = packageByRoute.get(route.id)
    if (!mapped) throw new Error(`No mapped Go package for route ${route.id}`)
    return { route, mapped }
  }).map(({ route, mapped }) => `\t${JSON.stringify(route.handlerKey)}: func(w http.ResponseWriter, r *http.Request) { routepkg_${mapped.goPackageKey}.${route.handlerExport}(w, r) },`).join('\n')
  const metadata = ordered.map(({ handlerKey, id, method, path }) =>
    JSON.stringify(handlerKey) + ': {' + [id, method, path].map((part) => JSON.stringify(part)).join(', ') + '},').join('\n')
  return { imports: importBlock, handlers, metadata }
}

/** Map route packages, generate the handler registry and compile one Gateway in the owning module context. */
export async function buildGateway(options: BuildGatewayOptions): Promise<BuiltGateway> {
  const limits = resolveGatewayLimits(options.gateway)
  const routes = [...options.routes]
  if (!isAbsolute(options.outputPath)) throw new Error('Gateway output path must be absolute')
  const expectedHandlers = new Set(routes.map((route) => handlerKey(route.id, route.method)))
  for (const route of routes) {
    if (route.handlerKey !== handlerKey(route.id, route.method)) throw new Error(`Unexpected handlerKey for ${route.id} ${route.method}`)
    if (!expectedHandlers.delete(route.handlerKey)) throw new Error(`Duplicate Go handlerKey ${route.handlerKey}`)
  }
  const manifestRoutes = options.manifest?.routes.filter((route) => route.runtime === 'go') ?? []
  const manifestKeys = new Set(manifestRoutes.map((route) => `${route.id}\0${route.method}\0${route.handlerKey}`))
  const buildKeys = new Set(routes.map((route) => `${route.id}\0${route.method}\0${route.handlerKey}`))
  if (options.manifest && (manifestKeys.size !== buildKeys.size || [...manifestKeys].some((key) => !buildKeys.has(key)))) throw new Error('Manifest Go route registrations do not match generated handlers')
  const methodsBySource = new Map<string, Set<string>>()
  for (const route of routes) {
    let methods = methodsBySource.get(route.sourcePath)
    if (!methods) {
      methods = new Set(await readGoRouteMethods(options.projectRoot, route.sourcePath))
      methodsBySource.set(route.sourcePath, methods)
    }
    if (!methods.has(route.handlerExport) || route.handlerExport !== route.method) {
      throw new Error(`Go route ${route.id} must export func ${route.method}(http.ResponseWriter, *http.Request) in ${route.sourcePath}`)
    }
  }
  const hostModule = await resolveHostModule(options.projectRoot, routes, options.goModuleDir)
  const identity = await identifyGateway(options.projectRoot, routes, {
    gateway: limits,
    goModuleDir: options.goModuleDir,
    goToolchainVersion: options.goToolchainVersion,
    goFlags: options.goFlags,
  })
  if (options.manifest && (options.manifest.gatewayArtifactId !== identity.gatewayArtifactId || options.manifest.goRegistryId !== identity.goRegistryId)) {
    throw new Error('Manifest Gateway or Go registry identity does not match generated sources')
  }
  const buildId = createGoBuildId()
  const packages = await mapGoRoutePackages(options.projectRoot, routes.map((route) => ({ routeId: route.id, sourcePath: route.sourcePath })), buildId)
  const cleanup = new Set(packages.map(({ stagingDirectory }) => stagingDirectory))
  try {
    const gatewayStaging = join(hostModule, 'polyroute_generated', 'staging', buildId)
    if (!cleanup.has(gatewayStaging)) {
      cleanup.add(await prepareGoStagingDirectory(hostModule, buildId))
    }
    const gatewayKey = `gateway_${identity.gatewayArtifactId.slice(0, 16)}`
    const gatewayDir = join(gatewayStaging, 'gateway', gatewayKey)
    await mkdir(gatewayDir, { recursive: true })
    const [mainTemplate, controlTemplate, registryTemplate] = await Promise.all([
      readFile(join(templateRoot, 'main.go'), 'utf8'),
      readFile(join(templateRoot, 'control.go'), 'utf8'),
      readFile(join(templateRoot, 'registry.go'), 'utf8'),
    ])
    const generatedMain = mainTemplate.replace('@@GATEWAY_ARTIFACT_ID@@', identity.gatewayArtifactId).replace('@@GO_REGISTRY_ID@@', identity.goRegistryId)
      .replace('@@MAX_REQUEST_BODY_BYTES@@', String(limits.maxRequestBodyBytes))
      .replace('@@REQUEST_TIMEOUT_MS@@', String(limits.requestTimeoutMs))
    const generatedRegistryParts = registrySource(routes, packages)
    const generatedRegistry = registryTemplate
      .replace('// @@IMPORTS@@', () => generatedRegistryParts.imports)
      .replace('// @@HANDLERS@@', () => generatedRegistryParts.handlers)
      .replace('// @@ROUTES@@', () => generatedRegistryParts.metadata)
    await Promise.all([
      writeFile(join(gatewayDir, 'main.go'), generatedMain),
      writeFile(join(gatewayDir, 'control.go'), controlTemplate),
      writeFile(join(gatewayDir, 'registry.go'), generatedRegistry),
    ])
    const destination = options.outputPath
    await mkdir(dirname(destination), { recursive: true })
    const goPackage = './' + relative(hostModule, gatewayDir).split(sep).join('/')
    await exec('go', ['build', '-trimpath', '-buildvcs=false', '-o', destination, goPackage], {
      cwd: hostModule,
      env: { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: options.goFlags ?? process.env.GOFLAGS },
      timeout: 120_000,
      windowsHide: true,
    })
    return { ...identity, executablePath: destination, packages }
  } finally {
    await removeGeneratedDirectories(await realpath(options.projectRoot), [...cleanup])
  }
}

export { handlerKey as createGoHandlerKey }
