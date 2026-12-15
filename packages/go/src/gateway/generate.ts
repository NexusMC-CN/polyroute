import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getGoRoutePackageFingerprints, inspectGoRoutePackages, mapGoRoutePackages, readGoRouteMethods, removeGeneratedDirectories, type MappedGoRoutePackage } from '../package/map.js'
import { createGoBuildId, prepareGoStagingDirectory } from '../package/staging.js'
import { inspectGatewayMiddleware, resolveGatewayOptions, type GatewayOptions, type GatewayMiddleware } from './middleware.js'
import { executeReadOnlyGo, inspectIpcBuildDependencies, resolveGoBuildContext } from './module.js'
import { bridgeRegistrationSource, discoverGatewayBridge, operationRegistrySource } from './catalog.js'
import { registrationSource, type GoRouteRegistration, type RegisteredGoRoute } from '../route/registration.js'

const templateRoot = fileURLToPath(new URL('../../templates/gateway/', import.meta.url))
const ipcTemplateNames = ['ipc_frame.go', 'ipc_json.go', 'ipc_server.go', 'ipc_v3.go', 'ipc_stream.go', 'ipc_transport_windows.go', 'ipc_transport_unix.go'] as const

export interface GatewayGoRoute {
  id: string
  sourcePath: string
  path: string
  method: string
  handlerKey: string
  handlerExport: string
  catchAllParam?: string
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
  routes: Array<{ id: string; path: string; method: string; runtime: 'go' | 'node'; handlerKey?: string; catchAllParam?: string }>
}

export interface BuildGatewayOptions {
  registrations?: readonly GoRouteRegistration[]
  registeredRoutes?: readonly RegisteredGoRoute[]
  gateway?: GatewayOptions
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
  registrations?: readonly GoRouteRegistration[]
  registeredRoutes?: readonly RegisteredGoRoute[]
  gateway?: GatewayOptions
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
  const limits = resolveGatewayOptions(identityOptions.gateway)
  const [main, control, registry, middlewareTemplate, bridgeTemplate, activationTemplate, lifecycleTemplate, ingressTemplate, registrationsTemplate] = await Promise.all([
    readFile(join(templateRoot, 'main.go'), 'utf8'),
    readFile(join(templateRoot, 'control.go'), 'utf8'),
    readFile(join(templateRoot, 'registry.go'), 'utf8'),
    readFile(join(templateRoot, 'middleware.go'), 'utf8'),
    readFile(join(templateRoot, 'bridge.go'), 'utf8'),
    readFile(join(templateRoot, 'activation.go'), 'utf8'),
    readFile(join(templateRoot, 'lifecycle.go'), 'utf8'),
    readFile(join(templateRoot, 'ingress.go'), 'utf8'),
    registrationSource(identityOptions.registrations ?? [], identityOptions.registeredRoutes ?? []),
  ])
  const fingerprints = await getGoRoutePackageFingerprints(projectRoot, routes.map((route) => ({ routeId: route.id, sourcePath: route.sourcePath })))
  const registrySource = routes.map((route) => JSON.stringify([route.handlerKey, route.id, route.method, route.path, route.handlerExport, route.catchAllParam ?? ''])).sort().join('\n')
    + JSON.stringify(identityOptions.registeredRoutes ?? [])
  const packageSource = fingerprints.map(({ modulePath, sourcePath, packageDigest }) => `${modulePath}:${sourcePath}:${packageDigest}`).sort().join('\n')
  const host = await resolveHostModule(projectRoot, routes, identityOptions.goModuleDir)
  const context = await resolveGoBuildContext(host, identityOptions.goFlags)
  const operations = limits.bridge?.operations ?? []
  const bridgeRegistrations = limits.bridge?.register ?? []
  const hasBridge = operations.length > 0 || bridgeRegistrations.length > 0
  const transportDependencies = hasBridge ? await inspectIpcBuildDependencies(host, context) : []
  const middleware = await inspectGatewayMiddleware(projectRoot, host, [...limits.middleware, ...operations, ...bridgeRegistrations, ...transportDependencies, ...identityOptions.registrations ?? []], identityOptions.goFlags, context)
  const bridgeCatalog = hasBridge ? await discoverGatewayBridge(projectRoot, host, limits.bridge!, identityOptions.goFlags) : []
  const ipcTemplates = hasBridge ? await Promise.all(['ipc_registry.go', 'ipc_registration.go', ...ipcTemplateNames].map(name => readFile(join(templateRoot, name), 'utf8'))) : []
  const registrationDigest = identityOptions.registrations?.length
    ? (await inspectGatewayMiddleware(projectRoot, host, identityOptions.registrations, identityOptions.goFlags, context)).digest : ''
  const goMod = await readFile(join(host, 'go.mod'), 'utf8')
  const toolchain = identityOptions.goToolchainVersion ?? /toolchain\s+(\S+)/m.exec(goMod)?.[1] ?? /go\s+(\S+)/m.exec(goMod)?.[1] ?? 'go-toolchain-unspecified'
  const buildFingerprint = [goMod, toolchain, context.flags, context.fingerprint ?? '', 'go build -mod=' + context.mode + ' -trimpath -buildvcs=false', JSON.stringify(limits), JSON.stringify(bridgeCatalog), middleware.digest].join('\0')
  return identitySource(main + middlewareTemplate + bridgeTemplate + activationTemplate + lifecycleTemplate + ingressTemplate + registrationsTemplate + ipcTemplates.join('\0') + 'registry-generator-v5-ipc', control, registry,
    digest(registrySource + packageSource + registrationDigest), buildFingerprint)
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

function registrySource(routes: readonly GatewayGoRoute[], packages: readonly MappedGoRoutePackage[], middleware: readonly GatewayMiddleware[], registeredRoutes: readonly RegisteredGoRoute[] = []) {
  const ordered = [...routes].sort((a, b) => a.handlerKey.localeCompare(b.handlerKey))
  const packageByRoute = new Map(packages.map((item) => [item.routeId, item]))
  const imports = new Map<string, string>()
  const middlewarePackages = new Map([...new Set(middleware.map(entry => entry.package))].map((path, index) => [path, 'middlewarepkg_' + index]))
  for (const [path, alias] of middlewarePackages) imports.set(path, alias + ' ' + JSON.stringify(path))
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
  const metadata = [...ordered, ...registeredRoutes].map(route =>
    JSON.stringify(route.handlerKey) + ': {' + [route.id, route.method, route.path, 'catchAllParam' in route ? route.catchAllParam ?? '' : ''].map(part => JSON.stringify(part)).join(', ') + '},').join('\n')
  const chain = middleware.map(entry => middlewarePackages.get(entry.package)! + '.' + entry.function + ',').join('\n')
  return { imports: importBlock, handlers, metadata, middleware: chain }
}

/** Map route packages, generate the handler registry and compile one Gateway in the owning module context. */
export async function buildGateway(options: BuildGatewayOptions): Promise<BuiltGateway> {
  const limits = resolveGatewayOptions(options.gateway)
  const routes = [...options.routes]
  if (!isAbsolute(options.outputPath)) throw new Error('Gateway output path must be absolute')
  const expectedHandlers = new Set(routes.map((route) => handlerKey(route.id, route.method)))
  for (const route of routes) {
    if (route.handlerKey !== handlerKey(route.id, route.method)) throw new Error(`Unexpected handlerKey for ${route.id} ${route.method}`)
    if (!expectedHandlers.delete(route.handlerKey)) throw new Error(`Duplicate Go handlerKey ${route.handlerKey}`)
  }
  const manifestRoutes = options.manifest?.routes.filter((route) => route.runtime === 'go') ?? []
  const manifestKeys = new Set(manifestRoutes.map((route) => JSON.stringify([route.id, route.method, route.handlerKey, route.path, route.catchAllParam ?? ''])))
  const buildKeys = new Set(routes.map((route) => JSON.stringify([route.id, route.method, route.handlerKey, route.path, route.catchAllParam ?? ''])))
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
  const context = await resolveGoBuildContext(hostModule, options.goFlags)
  const operations = limits.bridge?.operations ?? []
  const bridgeRegistrations = limits.bridge?.register ?? []
  const hasBridge = operations.length > 0 || bridgeRegistrations.length > 0
  const transportDependencies = hasBridge ? await inspectIpcBuildDependencies(hostModule, context) : []
  const middleware = await inspectGatewayMiddleware(options.projectRoot, hostModule, [...limits.middleware, ...operations, ...bridgeRegistrations, ...transportDependencies, ...options.registrations ?? []], options.goFlags, context)
  const identity = await identifyGateway(options.projectRoot, routes, {
    gateway: limits,
    goModuleDir: options.goModuleDir,
    goToolchainVersion: options.goToolchainVersion,
    goFlags: options.goFlags,
    registrations: options.registrations,
    registeredRoutes: options.registeredRoutes,
  })
  if (options.manifest && (options.manifest.gatewayArtifactId !== identity.gatewayArtifactId || options.manifest.goRegistryId !== identity.goRegistryId)) {
    throw new Error('Manifest Gateway or Go registry identity does not match generated sources')
  }
  const buildId = createGoBuildId()
  const packages = await mapGoRoutePackages(options.projectRoot, routes.map((route) => ({ routeId: route.id, sourcePath: route.sourcePath })), buildId)
  const cleanup = new Set(packages.map(({ stagingDirectory }) => stagingDirectory))
  try {
    const projectRoot = await realpath(options.projectRoot)
    const sharedImports = new Set([...options.registrations?.map(entry => entry.package) ?? [], ...operations.map(entry => entry.package), ...bridgeRegistrations.map(entry => entry.package)])
    // A file route can share an importable package with a registrar or private
    // operation. Import it once so globals and init are shared by all entrances.
    const bindingPackages = packages.map(mapped => {
      const source = routes.find(route => route.id === mapped.routeId)!.sourcePath
      const directory = relative(mapped.moduleRoot, dirname(resolve(projectRoot, source))).split(sep).join('/')
      const originalImport = mapped.modulePath + (directory ? '/' + directory : '')
      return sharedImports.has(originalImport) ? { ...mapped, importPath: originalImport } : mapped
    })
    const gatewayStaging = join(middleware.root, 'polyroute_generated', 'staging', buildId)
    if (!cleanup.has(gatewayStaging)) {
      cleanup.add(await prepareGoStagingDirectory(middleware.root, buildId))
    }
    const gatewayKey = `gateway_${identity.gatewayArtifactId.slice(0, 16)}`
    const gatewayDir = join(gatewayStaging, 'gateway', gatewayKey)
    await mkdir(gatewayDir, { recursive: true })
    const [mainTemplate, controlTemplate, registryTemplate, middlewareTemplate, bridgeTemplate, activationTemplate, lifecycleTemplate, ingressTemplate] = await Promise.all([
      readFile(join(templateRoot, 'main.go'), 'utf8'),
      readFile(join(templateRoot, 'control.go'), 'utf8'),
      readFile(join(templateRoot, 'registry.go'), 'utf8'),
      readFile(join(templateRoot, 'middleware.go'), 'utf8'),
      readFile(join(templateRoot, 'bridge.go'), 'utf8'),
      readFile(join(templateRoot, 'activation.go'), 'utf8'),
      readFile(join(templateRoot, 'lifecycle.go'), 'utf8'),
      readFile(join(templateRoot, 'ingress.go'), 'utf8'),
    ])
    const generatedMain = mainTemplate.replace('@@GATEWAY_ARTIFACT_ID@@', identity.gatewayArtifactId).replace('@@GO_REGISTRY_ID@@', identity.goRegistryId)
      .replace('@@MAX_REQUEST_BODY_BYTES@@', String(limits.maxRequestBodyBytes))
      .replace('@@REQUEST_TIMEOUT_MS@@', String(limits.requestTimeoutMs))
    const generatedRegistryParts = registrySource(routes, bindingPackages, limits.middleware, options.registeredRoutes)
    const generatedRegistry = registryTemplate
      .replace('// @@IMPORTS@@', () => generatedRegistryParts.imports)
      .replace('// @@HANDLERS@@', () => generatedRegistryParts.handlers)
      .replace('// @@ROUTES@@', () => generatedRegistryParts.metadata)
      .replace('// @@MIDDLEWARE@@', () => generatedRegistryParts.middleware)
    await Promise.all([
      writeFile(join(gatewayDir, 'main.go'), generatedMain),
      writeFile(join(gatewayDir, 'control.go'), controlTemplate),
      writeFile(join(gatewayDir, 'registry.go'), generatedRegistry),
      writeFile(join(gatewayDir, 'middleware.go'), middlewareTemplate),
      writeFile(join(gatewayDir, 'bridge.go'), bridgeTemplate),
      writeFile(join(gatewayDir, 'activation.go'), activationTemplate),
      writeFile(join(gatewayDir, 'lifecycle.go'), lifecycleTemplate),
      writeFile(join(gatewayDir, 'ingress.go'), ingressTemplate),
      writeFile(join(gatewayDir, 'registration.go'), await registrationSource(options.registrations ?? [], options.registeredRoutes ?? [])),
    ])
    if (hasBridge) {
      const catalog = await discoverGatewayBridge(options.projectRoot, hostModule, limits.bridge!, options.goFlags)
      await writeFile(join(gatewayDir, 'ipc_registration.go'), await bridgeRegistrationSource(bridgeRegistrations, catalog))
      await writeFile(join(gatewayDir, 'ipc_registry.go'), operationRegistrySource(await readFile(join(templateRoot, 'ipc_registry.go'), 'utf8'), operations).replace('// @@REQUIRE_V3@@', bridgeRegistrations.length ? 'ipcRequireV3 = true; bridgeNeedsInstance = true' : ''))
      await Promise.all(ipcTemplateNames.map(async name => writeFile(join(gatewayDir, name), await readFile(join(templateRoot, name), 'utf8'))))
    }
    const destination = options.outputPath
    await mkdir(dirname(destination), { recursive: true })
    const goPackage = './' + relative(hostModule, gatewayDir).split(sep).join('/')
    // File-route fingerprints also cover ordinary imported native helpers.
    // Their stable import paths need the same cache invalidation as middleware.
    if (context.cgoEnabled && routes.length) context.nativeResourceDigest = digest(JSON.stringify([context.nativeResourceDigest ?? '', identity.goRegistryId]))
    await executeReadOnlyGo(['build', '-mod=' + context.mode, '-trimpath', '-buildvcs=false', '-o', destination, goPackage], hostModule, context, {
      timeout: 120_000,
    })
    const after = await identifyGateway(options.projectRoot, routes, options)
    if (after.gatewayArtifactId !== identity.gatewayArtifactId || after.goRegistryId !== identity.goRegistryId) {
      throw new Error('Go build inputs changed during compilation')
    }
    return { ...identity, executablePath: destination, packages: bindingPackages }
  } finally {
    await removeGeneratedDirectories(await realpath(options.projectRoot), [...cleanup])
  }
}

export { handlerKey as createGoHandlerKey }
