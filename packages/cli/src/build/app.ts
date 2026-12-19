import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { toBuildDescriptors, type GoBuildPackage } from '@nexusmc-cn/polyroute-autoload'
import { deriveGenerationId, deriveNodeArtifactId, parseManifest, validateRouteSet, type RuntimeRoute } from '@nexusmc-cn/polyroute-core'
import { buildGateway, buildIngress, identifyIngress, createGoHandlerKey, identifyGateway, type GatewayGoRoute } from '@nexusmc-cn/polyroute-go'
import { buildTypeScript } from '@nexusmc-cn/polyroute-typescript'
import { buildReScript } from '@nexusmc-cn/polyroute-rescript'
import { collectNodeArtifacts } from './artifact.js'
import { projectSnapshotPrefix, scanProjectSnapshot } from './snapshot.js'
import type { GenerationCandidate, StagedGeneration } from '../generation/build.js'
import type { PluginDescriptor } from '@nexusmc-cn/polyroute-plugin'
import { collectPluginResources } from './plugins.js'
import { businessConfig, configNames, projectPath, readOptionalFile, type PolyRouteConfig } from '../config/index.js'
import { discoverGeneration, type DiscoverNode } from './discovery.js'
import { catalogPath, readRegistrationCatalog, registrationCatalog, routingConfig, scanConfiguredRoutes } from './routing.js'

const gatewayFilename = process.platform === 'win32' ? 'gateway.exe' : 'gateway'
const ingressFilename = process.platform === 'win32' ? 'ingress.exe' : 'ingress'
const lockfiles = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb']
const execute = promisify(execFile)

function manifestPluginRoutes(plugins: readonly PluginDescriptor[]): RuntimeRoute[] {
  return plugins.flatMap((plugin) => (plugin.routes ?? []).flatMap((route) => route.methods.map((method): RuntimeRoute => ({
    id: route.id, source: 'polyroute.config.ts#plugin:' + plugin.name, path: route.path, method,
    language: 'plugin', runtime: 'node', pluginName: plugin.name,
    ...(route.constraints ? { constraints: route.constraints } : {}),
  }))))
}

async function digestFiles(root: string, paths: readonly string[]) {
  const hash = createHash('sha256')
  for (const path of paths) {
    const data = await readOptionalFile(join(root, path))
    if (data) hash.update(JSON.stringify([path, createHash('sha256').update(data).digest('hex')]))
  }
  return hash.digest('hex')
}

export function projectState(root: string) {
  return { buildRoot: join(root, '.polyroute', 'builds'), pointerPath: join(root, '.polyroute', 'current.json') }
}

export async function buildWorkspace<T>(root: string, build: (scratch: string) => Promise<T>): Promise<T> {
  const privateDir = join(root, '.polyroute')
  await mkdir(privateDir, { recursive: true })
  const scratch = await mkdtemp(join(privateDir, 'compile-'))
  try {
    return await build(scratch)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function checkGoToolchain(root: string): Promise<string> {
  let version: string
  try {
    const { stdout } = await execute('go', ['version'], {
      cwd: root, windowsHide: true, timeout: 10_000, env: { ...process.env, GOTOOLCHAIN: 'local' },
    })
    version = stdout.trim()
  } catch (error) {
    throw new Error('PolyRoute requires Go 1.26 or later. Install Go and add it to PATH.', { cause: error })
  }
  const match = /\bgo(\d+)\.(\d+)\b/.exec(version)
  if (!match || Number(match[1]) < 1 || (Number(match[1]) === 1 && Number(match[2]) < 26)) {
    throw new Error('PolyRoute requires Go 1.26 or later. Found ' + version)
  }
  const settings = await execute('go', ['env', 'GOOS', 'GOARCH', 'GOEXPERIMENT', 'CGO_ENABLED', 'GOFLAGS', 'GOWORK'], {
    cwd: root, windowsHide: true, timeout: 10_000, env: { ...process.env, GOTOOLCHAIN: 'local' },
  })
  return version + '\n' + settings.stdout.trim()
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export async function buildInputFingerprints(
  root: string,
  config: Required<PolyRouteConfig>,
  generation: StagedGeneration,
  goToolchainVersion: string,
): Promise<{ node: string; gateway: string }> {
  const routes = await scanConfiguredRoutes(root, config)
  const registered = await readRegistrationCatalog(generation.directory)
  const pluginResources = await collectPluginResources(root, config.plugins)
  const goRoutes: GatewayGoRoute[] = routes.filter((route) => route.language === 'go').flatMap((route) => route.methods.map((method) => ({
    id: route.id, sourcePath: route.source, path: route.path, method,
    ...(route.catchAllParam ? { catchAllParam: route.catchAllParam } : {}),
    handlerExport: route.exports[method]!, handlerKey: createGoHandlerKey(route.id, method),
  })))
  const identity = await identifyGateway(root, goRoutes, {
    gateway: config.gateway,
    goModuleDir: config.goModuleDir === '.' ? undefined : config.goModuleDir,
    goToolchainVersion,
    registrations: routingConfig(config).go,
    registeredRoutes: registered?.routes ?? [],
  })
  const nodeEntries = generation.manifest.routes.filter((route) => route.runtime === 'node' && 'entry' in route).map((route) => route.entry.replace(/^node\/project\//, ''))
  const generated = new Set((generation.generatedNodeFiles ?? nodeEntries).map(pathKey))
  // Poll the recorded inputs, not mutable compiler outputs. A source edit must
  // still be detected if the last emit is broken or an input has been deleted.
  const dependencies = [...new Set([
    ...(generation.nodeInputFiles ?? (await collectNodeArtifacts(root, nodeEntries)).files.map(file => file.destinationPath)),
    ...pluginResources.inputFiles,
  ])]
  const snapshot = await scanProjectSnapshot(root, config.nodeSnapshot.exclude)
  const inputs = new Set([
    ...snapshot.files.map(file => file.destinationPath), ...dependencies,
    config.tsconfig, config.rescriptConfig, 'package.json',
    'polyroute.config.ts', 'polyroute.config.js', 'polyroute.config.mjs', 'polyroute.config.json',
    ...lockfiles,
  ])
  const hash = createHash('sha256')
  hash.update(JSON.stringify(['directories', snapshot.directories]))
  for (const path of [...inputs].sort()) {
    if (configNames.includes(path)) continue
    if (generated.has(pathKey(path))) continue
    // Gateway-only edits must remain publishable even while Node sources are broken.
    if (/\.go$/i.test(path) || /(?:^|\/)go\.(?:mod|sum|work|work\.sum)$/.test(path)) continue
    const source = await readOptionalFile(join(root, path))
    hash.update(JSON.stringify([path, source ? createHash('sha256').update(source).digest('hex') : null]))
  }
  hash.update(pluginResources.digest)
  hash.update(JSON.stringify(businessConfig(config)))
  return { node: hash.digest('hex'), gateway: JSON.stringify(identity) }
}

export async function buildApp(
  root: string,
  config: Required<PolyRouteConfig>,
  scratch: string,
  goToolchainVersion: string,
  reuseGateway?: StagedGeneration,
  mode: 'all' | 'node' | 'gateway' = 'all',
  discover?: DiscoverNode,
): Promise<{ candidate: GenerationCandidate; reusedGateway: boolean; inputFingerprints?: { node?: string; gateway: string } }> {
  const { namespace, routesDir, tsconfig, rescriptConfig } = config
  const discovered = await scanConfiguredRoutes(root, config)
  const registered = await registrationCatalog(root, config, scratch, reuseGateway)
  const pluginResources = await collectPluginResources(root, config.plugins)
  const pluginRoutes = manifestPluginRoutes(config.plugins)
  const ownership = validateRouteSet([
    ...registered.routes.map(route => ({ ...route, methods: [route.method] })),
    ...discovered.flatMap((route) => route.methods.map((method) => ({
      id: route.id, path: route.path, methods: [method], source: route.source,
      runtime: route.language === 'go' ? 'go' as const : 'node' as const,
    }))),
    ...pluginRoutes.map((route) => ({ ...route, methods: [route.method], runtime: 'node' as const })),
  ])
  if (ownership.length > 0) {
    const conflict = ownership[0]!
    throw new Error(conflict.method + ' ' + conflict.canonicalPath + ' route collision between ' + JSON.stringify(conflict.sources[0]) + ' and ' + JSON.stringify(conflict.sources[1]))
  }
  const sources = (language: 'typescript' | 'rescript') => discovered.filter((route) => route.language === language).map((route) => route.source)
  const goRoutes: GatewayGoRoute[] = discovered.filter((route) => route.language === 'go').flatMap((route) => route.methods.map((method) => ({
    id: route.id,
    sourcePath: route.source,
    ...(route.catchAllParam ? { catchAllParam: route.catchAllParam } : {}),
    path: route.path,
    method,
    handlerExport: route.exports[method]!,
    handlerKey: createGoHandlerKey(route.id, method),
  })))
  const goOptions = {
    registrations: routingConfig(config).go,
    registeredRoutes: registered.routes,
    gateway: config.gateway,
    goToolchainVersion,
    goModuleDir: config.goModuleDir === '.' ? undefined : config.goModuleDir,
  }
  const identity = await identifyGateway(root, goRoutes, goOptions)
  const reusable = reuseGateway?.manifest.gatewayArtifactId === identity.gatewayArtifactId
    && reuseGateway.manifest.goRegistryId === identity.goRegistryId
  const nodeRoutes = discovered.filter((route) => route.language !== 'go')
  const tsSources = sources('typescript')
  const rsSources = sources('rescript')
  const results = mode === 'gateway' ? [] : await Promise.allSettled([
    tsSources.length ? buildTypeScript({ projectRoot: root, tsconfig, sourceFiles: tsSources }) : undefined,
    rsSources.length ? buildReScript({ projectRoot: root, configPath: rescriptConfig, sourceFiles: rsSources }) : undefined,
  ] as const)
  const tsResult = results[0]
  const rsResult = results[1]
  if (tsResult?.status === 'rejected') throw tsResult.reason
  if (rsResult?.status === 'rejected') throw rsResult.reason
  const ts = tsResult?.status === 'fulfilled' ? tsResult.value : undefined
  const rs = rsResult?.status === 'fulfilled' ? rsResult.value : undefined

  const nodeEntries = new Map([...ts?.entries ?? [], ...rs?.entries ?? []])
  const localPluginEntries = config.plugins.filter(plugin => plugin.module.startsWith('./') || plugin.module.startsWith('../')).map(plugin => plugin.module)
  const artifacts = mode === 'gateway' ? { files: [], directories: [], digest: '' }
    : await collectNodeArtifacts(root, [...nodeEntries.values(), ...localPluginEntries], { snapshot: true, exclude: config.nodeSnapshot.exclude })
  const [sourceDigest, configFilesDigest, lockfileDigest] = await Promise.all([
    digestFiles(root, [...tsSources, ...rsSources].sort()),
    digestFiles(root, [...ts ? [tsconfig] : [], ...rs ? [rescriptConfig] : [], 'package.json']),
    digestFiles(root, lockfiles),
  ])
  const configDigest = createHash('sha256').update(configFilesDigest).update(JSON.stringify(businessConfig(config))).digest('hex')
  const reuseNode = mode === 'gateway' && reuseGateway
  const generatedNodeFiles = reuseNode
    ? reuseGateway.generatedNodeFiles
    : [...new Set([...ts?.files ?? [], ...rs?.files ?? []])].sort()
  const generatedPaths = new Set((generatedNodeFiles ?? []).map(pathKey))
  const nodeInputFiles = reuseNode
    ? reuseGateway.nodeInputFiles
    : [...new Set([
      ...ts?.inputFiles ?? [], ...rs?.inputFiles ?? [],
      ...artifacts.files.map(file => file.destinationPath), ...pluginResources.inputFiles,
    ])].filter(path => !generatedPaths.has(pathKey(path))).sort()
  const nodeArtifactId = reuseNode
    ? reuseGateway.manifest.nodeArtifactId
    : deriveNodeArtifactId({
    sourceDigest,
    configDigest,
    lockfileDigest,
    artifactDigest: createHash('sha256').update(artifacts.digest).update(pluginResources.digest).digest('hex'),
    toolchainVersion: JSON.stringify({ node: process.versions.node, typescript: ts?.toolchainVersion, rescript: rs?.toolchainVersion }),
    })

  const { gatewayArtifactId, goRegistryId } = identity
  let gatewayExecutable: string | undefined
  const goPackages = new Map<string, GoBuildPackage>()
  if (reusable) {
    gatewayExecutable = reuseGateway?.gatewayExecutablePath
  } else {
    const gateway = await buildGateway({
      projectRoot: root,
      outputPath: join(scratch, gatewayFilename),
      routes: goRoutes,
      ...goOptions,
    })
    if (gateway.gatewayArtifactId !== gatewayArtifactId || gateway.goRegistryId !== goRegistryId) {
      throw new Error('Go build inputs changed during compilation')
    }
    gatewayExecutable = gateway.executablePath
    for (const { routeId, importPath, goPackageKey } of gateway.packages) {
      const source = goRoutes.find((route) => route.id === routeId)!.sourcePath
      goPackages.set(source, { importPath, goPackageKey })
    }
  }

  const descriptorRoutes = mode === 'gateway' ? discovered.filter((route) => route.language === 'go')
    : reusable ? nodeRoutes : discovered
  const stagedEntries = new Map([...nodeEntries].map(([source, entry]) => [source, projectSnapshotPrefix + entry]))
  const descriptors = toBuildDescriptors(descriptorRoutes, { nodeEntries: stagedEntries, goPackages })
  const routes: RuntimeRoute[] = descriptors.map((route) => {
    if (route.runtime === 'node') return route
    const { id, source, path, method, language, runtime, handlerKey, catchAllParam } = route
    return { id, source, path, method, language, runtime, handlerKey, ...(catchAllParam ? { catchAllParam } : {}) }
  })
  routes.push(...registered.routes)
  // Plugin routes share the same immutable Manifest and Node generation as compiled handlers.
  if (!reuseNode) routes.push(...pluginRoutes)
  // Route metadata can change while the compiled Go registry remains compatible.
  if (reuseNode && reuseGateway) routes.push(...reuseGateway.manifest.routes.filter((route) => route.runtime === 'node'))
  if (reusable) routes.push(...goRoutes.map(({ id, path, sourcePath, method, handlerKey, catchAllParam }): RuntimeRoute => ({
    id, path, source: sourcePath, method: method as RuntimeRoute['method'], handlerKey, language: 'go', runtime: 'go',
    ...(catchAllParam ? { catchAllParam } : {}),
  })))
  // Gateway reuse assembles file/native routes in a different order. The same
  // generation identity must always persist exactly the same Manifest array.
  routes.sort((a, b) => a.id.localeCompare(b.id, 'en') || a.method.localeCompare(b.method, 'en'))
  const ingressArtifactId = await identifyIngress()
  const ingressExecutable = reuseGateway?.ingressArtifactId === ingressArtifactId && reuseGateway.ingressExecutablePath
    ? reuseGateway.ingressExecutablePath : (await buildIngress(join(scratch, ingressFilename))).executablePath
  const generation = { gatewayArtifactId, goRegistryId, nodeArtifactId, routes }
  const manifest = parseManifest({ manifestVersion: 1, generationId: deriveGenerationId({ ...generation, ingressArtifactId }), ...generation })
  if (!gatewayExecutable) throw new Error('Gateway executable is missing')
  let directories = (artifacts.directories ?? []).map(path => projectSnapshotPrefix + path)
  let nodeFiles = artifacts.files.map(file => ({ ...file, destinationPath: projectSnapshotPrefix + file.destinationPath }))
  if (!reuseNode) {
    const runtimePluginsPath = join(scratch, 'node-plugins.json')
    await writeFile(runtimePluginsPath, JSON.stringify(pluginResources.descriptors) + '\n')
    nodeFiles = mergeGenerationFiles([...nodeFiles, ...pluginResources.files, { sourcePath: runtimePluginsPath, destinationPath: 'node/plugins.json' }])
  }
  if (reuseNode && reuseGateway) {
    const generationFiles = JSON.parse(await readFile(join(reuseGateway.directory, '.polyroute-generation.json'), 'utf8')) as { files: string[]; directories?: string[]; gatewayExecutablePath?: string; ingressExecutablePath?: string }
    directories = generationFiles.directories ?? []
    nodeFiles = generationFiles.files.filter((path) => path !== generationFiles.gatewayExecutablePath && path !== generationFiles.ingressExecutablePath && path !== catalogPath).map((destinationPath) => ({
      sourcePath: join(reuseGateway.directory, ...destinationPath.split('/')),
      destinationPath,
    }))
  }
  const candidate: GenerationCandidate = {
    directories,
    generatedNodeFiles, nodeInputFiles, manifest,
    files: [...nodeFiles, { sourcePath: join(scratch, catalogPath), destinationPath: catalogPath }, { sourcePath: gatewayExecutable, destinationPath: gatewayFilename }, { sourcePath: ingressExecutable, destinationPath: ingressFilename }],
    gatewayExecutablePath: gatewayFilename,
    ingressExecutablePath: ingressFilename, ingressArtifactId,
  }
  let completed = candidate
  let builtNodeFingerprint: string | undefined
  if (config.plugins.length > 0 && !reuseNode) {
    const inputGeneration: StagedGeneration = {
      manifest, directory: scratch, manifestPath: join(scratch, 'manifest.json'), generatedNodeFiles, nodeInputFiles,
    }
    const beforeDiscovery = await buildInputFingerprints(root, config, inputGeneration, goToolchainVersion)
    completed = await discoverGeneration(root, scratch, config.namespace, candidate, discover)
    const afterDiscovery = await buildInputFingerprints(root, config, inputGeneration, goToolchainVersion)
    if (beforeDiscovery.node !== afterDiscovery.node || beforeDiscovery.gateway !== afterDiscovery.gateway) {
      throw new Error('Build inputs changed during route discovery')
    }
    builtNodeFingerprint = afterDiscovery.node
  } else if (mode !== 'gateway') {
    // No discovery copy exists yet: staging verifies the collected SHA-256
    // values, so any live edit after this read rejects this candidate.
    const inputGeneration: StagedGeneration = { manifest, directory: scratch, manifestPath: join(scratch, 'manifest.json'), generatedNodeFiles, nodeInputFiles }
    builtNodeFingerprint = (await buildInputFingerprints(root, config, inputGeneration, goToolchainVersion)).node
  }
  return {
    reusedGateway: reusable,
    candidate: completed,
    inputFingerprints: { node: builtNodeFingerprint, gateway: JSON.stringify(identity) },
  }
}


function mergeGenerationFiles(files: readonly { sourcePath: string; destinationPath: string }[]) {
  const byDestination = new Map<string, { sourcePath: string; destinationPath: string }>()
  for (const file of files) {
    const prior = byDestination.get(file.destinationPath)
    if (prior && prior.sourcePath !== file.sourcePath) throw new Error('Conflicting Node generation artifact: ' + file.destinationPath)
    byDestination.set(file.destinationPath, file)
  }
  return [...byDestination.values()]
}
