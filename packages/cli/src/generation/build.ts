import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { parseManifest, type RouteManifest } from '@nexusmc-cn/polyroute-core'
import type { ReloadRequest, ReloadResponse } from '@nexusmc-cn/polyroute-shared'
import { assertSafeGenerationId, commitGenerationPointer, readCurrentGeneration } from './pointer.js'
import { reloadNodeGeneration } from './node.js'
import { restartGatewayGeneration } from './gateway.js'
import { rollbackGeneration } from './rollback.js'

export { readCurrentGeneration, writeCurrentGeneration } from './pointer.js'

const manifestFilename = 'manifest.json'
const metadataFilename = '.polyroute-generation.json'

export interface GenerationFile {
  sourcePath: string
  destinationPath: string
  sha256?: string
}

/** Compiler provenance and mutable project inputs, separate from runtime artifacts. */
export interface NodeBuildInputs {
  generatedNodeFiles?: readonly string[]
  nodeInputFiles?: readonly string[]
}

export interface GenerationCandidate extends NodeBuildInputs {
  ingressExecutablePath?: string
  ingressArtifactId?: string
  directories?: readonly string[]
  manifest: unknown
  files: readonly GenerationFile[]
  gatewayExecutablePath?: string
}

export interface StagedGeneration extends NodeBuildInputs {
  ingressExecutablePath?: string
  ingressArtifactId?: string
  manifest: RouteManifest
  directory: string
  manifestPath: string
  gatewayExecutablePath?: string
}

interface GenerationMetadata extends NodeBuildInputs {
  ingressExecutablePath?: string
  ingressArtifactId?: string
  directories?: string[]
  gatewayExecutablePath?: string
  files: string[]
}

export interface ManagedNodeRuntime {
  gatewayControlProtocol?:3
  nodeInstanceId?:string
  generationId: string
  nodeArtifactId: string
  endpoint: string
  nodeToken: string
  process?: unknown
}

export interface ManagedGatewayProcess {
  process: unknown
  publicAddress: string
}

export interface GenerationSupervisor {
  controlToken: string
  getActiveNode(): ManagedNodeRuntime | Promise<ManagedNodeRuntime>
  getActiveGateway(): ManagedGatewayProcess | Promise<ManagedGatewayProcess>
  startNode(generation: StagedGeneration): Promise<ManagedNodeRuntime>
  readNodeReadiness(node: ManagedNodeRuntime): Promise<{ generationId: string; nodeArtifactId: string }>
  stopNode(node: ManagedNodeRuntime): Promise<void>
  drainNode(node: ManagedNodeRuntime): Promise<void>
  reloadGateway(gateway: ManagedGatewayProcess, request: ReloadRequest, controlToken: string): Promise<ReloadResponse>
  checkGateway(generation: StagedGeneration, node: ManagedNodeRuntime): Promise<GatewayIdentity>
  stopGateway(gateway: ManagedGatewayProcess): Promise<void>
  startGateway(input: {
    generation: StagedGeneration
    executablePath: string
    node: ManagedNodeRuntime
    publicAddress: string
  }): Promise<ManagedGatewayProcess>
  readGatewayReadiness(gateway: ManagedGatewayProcess): Promise<GatewayIdentity>
  setActiveNode(node: ManagedNodeRuntime): void | Promise<void>
  setActiveGateway(gateway: ManagedGatewayProcess): void | Promise<void>
  restoreGatewayRoute?(gateway: ManagedGatewayProcess): Promise<void>
  retainGatewayCandidate?(node: ManagedNodeRuntime): void | Promise<void>
  /** Return an undo action when the custom pointer contains additional history. */
  writePointer?(pointerPath: string, generationId: string): Promise<void | (() => Promise<void>)>
  onDiagnostic?(message: string): void
}

export interface GatewayIdentity {
  generationId: string
  gatewayArtifactId: string
  nodeArtifactId: string
  goRegistryId: string
}

export interface GenerationManagerOptions {
  buildRoot: string
  pointerPath: string
}

function normalizeDestination(destinationPath: string): string {
  if (!destinationPath || destinationPath.includes('\\') || destinationPath.startsWith('/') || isAbsolute(destinationPath)) {
    throw new Error(`Invalid generation artifact path: ${destinationPath}`)
  }
  const segments = destinationPath.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || /[\x00-\x1f\x7f:]/.test(segment))) {
    throw new Error(`Invalid generation artifact path: ${destinationPath}`)
  }
  return segments.join('/')
}

function resolveGenerationPath(directory: string, destinationPath: string): string {
  const resolved = join(directory, ...destinationPath.split('/'))
  const pathFromRoot = relative(directory, resolved)
  if (pathFromRoot === '..' || pathFromRoot.startsWith('..' + sep) || isAbsolute(pathFromRoot)) {
    throw new Error(`Generation artifact escapes its directory: ${destinationPath}`)
  }
  return resolved
}

function nodeBuildInputs(value: NodeBuildInputs): NodeBuildInputs {
  const result: NodeBuildInputs = {}
  for (const key of ['generatedNodeFiles', 'nodeInputFiles'] as const) {
    const paths = value[key]
    if (paths === undefined) continue
    if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) {
      throw new Error('Generation Node input metadata is invalid: ' + key)
    }
    result[key] = [...new Set(paths.map(normalizeDestination))].sort()
  }
  return result
}

async function verifyGenerationFiles(directory: string, metadata: GenerationMetadata): Promise<void> {
  if (metadata.directories !== undefined && (!Array.isArray(metadata.directories) || metadata.directories.some(path => typeof path !== 'string'))) {
    throw new Error('Generation directory metadata is invalid')
  }
  for (const destination of metadata.directories ?? []) {
    if (!(await stat(resolveGenerationPath(directory, normalizeDestination(destination)))).isDirectory()) throw new Error('Generation directory is missing: ' + destination)
  }
  for (const destination of metadata.files) {
    const path = resolveGenerationPath(directory, normalizeDestination(destination))
    const details = await stat(path)
    if (!details.isFile()) throw new Error(`Generation artifact is not a file: ${destination}`)
  }
  if (metadata.gatewayExecutablePath && !metadata.files.includes(metadata.gatewayExecutablePath)) {
    throw new Error('Gateway executable is missing from generation artifacts')
  }
  if (Boolean(metadata.ingressExecutablePath) !== Boolean(metadata.ingressArtifactId)
    || metadata.ingressArtifactId !== undefined && !/^[a-f0-9]{64}$/.test(metadata.ingressArtifactId)
    || metadata.ingressExecutablePath && !metadata.files.includes(metadata.ingressExecutablePath)) {
    throw new Error('Ingress identity or executable is missing from generation artifacts')
  }
}

export async function loadGeneration(buildRoot: string, generationId: string): Promise<StagedGeneration> {
  assertSafeGenerationId(generationId)
  const directory = join(buildRoot, generationId)
  const manifestPath = join(directory, manifestFilename)
  const manifest = parseManifest(JSON.parse(await readFile(manifestPath, 'utf8')))
  if (manifest.generationId !== generationId) throw new Error('Generation directory and Manifest IDs do not match')
  const metadata = JSON.parse(await readFile(join(directory, metadataFilename), 'utf8')) as GenerationMetadata
  if (!metadata || !Array.isArray(metadata.files) || metadata.files.some((item) => typeof item !== 'string')) {
    throw new Error('Generation metadata is invalid')
  }
  if (metadata.gatewayExecutablePath !== undefined) normalizeDestination(metadata.gatewayExecutablePath)
  if (metadata.ingressExecutablePath !== undefined) normalizeDestination(metadata.ingressExecutablePath)
  const inputs = nodeBuildInputs(metadata)
  await verifyGenerationFiles(directory, metadata)
  for (const route of manifest.routes) {
    if (route.runtime === 'node' && 'entry' in route && !metadata.files.includes(route.entry)) {
      throw new Error(`Node entry is missing from generation artifacts: ${route.entry}`)
    }
  }
  return {
    ...inputs,
    manifest,
    directory,
    manifestPath,
    ...(metadata.gatewayExecutablePath ? { gatewayExecutablePath: resolveGenerationPath(directory, metadata.gatewayExecutablePath) } : {}),
    ...(metadata.ingressExecutablePath ? { ingressExecutablePath: resolveGenerationPath(directory, metadata.ingressExecutablePath), ingressArtifactId: metadata.ingressArtifactId } : {}),
  }
}

async function publishDirectory(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination)
      return
    } catch (error) {
      if (attempt === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await delay(20 * 2 ** attempt)
    }
  }
}

async function stageGeneration(buildRoot: string, candidate: GenerationCandidate): Promise<StagedGeneration> {
  const manifest = parseManifest(candidate.manifest)
  const inputs = nodeBuildInputs(candidate)
  assertSafeGenerationId(manifest.generationId)
  const temporaryDirectory = join(buildRoot, `${manifest.generationId}.tmp`)
  const directory = join(buildRoot, manifest.generationId)
  const files: string[] = []
  const destinations = new Set<string>()
  const gatewayExecutablePath = candidate.gatewayExecutablePath === undefined
    ? undefined
    : normalizeDestination(candidate.gatewayExecutablePath)
  const ingressExecutablePath = candidate.ingressExecutablePath === undefined ? undefined : normalizeDestination(candidate.ingressExecutablePath)
  if ((candidate.ingressExecutablePath === undefined) !== (candidate.ingressArtifactId === undefined)
    || candidate.ingressArtifactId !== undefined && !/^[a-f0-9]{64}$/.test(candidate.ingressArtifactId)) {
    throw new Error('Ingress executable and artifact identity must be provided together')
  }

  await mkdir(buildRoot, { recursive: true })
  const existing = await stat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (existing) {
    const staged = await loadGeneration(buildRoot, manifest.generationId)
    if (!isDeepStrictEqual(staged.manifest, manifest)) throw new Error('Generation ID is already bound to a different Manifest')
    if (staged.ingressArtifactId !== candidate.ingressArtifactId
      || staged.ingressExecutablePath !== (ingressExecutablePath ? resolveGenerationPath(directory, ingressExecutablePath) : undefined)) {
      throw new Error('Generation ID is already bound to different ingress artifacts')
    }
    // Old immutable generations may predate provenance metadata. Keep them
    // immutable while retaining the fresh compiler's records for this watcher.
    return { ...staged, ...inputs }
  }
  await mkdir(temporaryDirectory)
  try {
    const directories = [...new Set((candidate.directories ?? []).map(normalizeDestination))].sort()
    for (const destination of directories) await mkdir(resolveGenerationPath(temporaryDirectory, destination), { recursive: true })
    for (const file of candidate.files) {
      const destination = normalizeDestination(file.destinationPath)
      if (destination === manifestFilename || destination === metadataFilename || destinations.has(destination)) {
        throw new Error(`Duplicate or reserved generation artifact path: ${destination}`)
      }
      destinations.add(destination)
      const target = resolveGenerationPath(temporaryDirectory, destination)
      await mkdir(dirname(target), { recursive: true })
      await copyFile(file.sourcePath, target)
      if (file.sha256 !== undefined && createHash('sha256').update(await readFile(target)).digest('hex') !== file.sha256) {
        throw new Error('Node snapshot bytes changed after collection: ' + destination)
      }
      files.push(destination)
    }
    for (const route of manifest.routes) {
      if (route.runtime === 'node' && 'entry' in route && !destinations.has(route.entry)) {
        throw new Error(`Node entry is missing from generation artifacts: ${route.entry}`)
      }
    }
    if (manifest.routes.some((route) => route.runtime === 'go') && !gatewayExecutablePath) {
      throw new Error('Go routes require a Gateway executable artifact')
    }
    const metadata: GenerationMetadata = {
      directories,
      ...inputs,
      files,
      ...(gatewayExecutablePath ? { gatewayExecutablePath } : {}),
      ...(ingressExecutablePath ? { ingressExecutablePath, ingressArtifactId: candidate.ingressArtifactId } : {}),
    }
    await writeFile(join(temporaryDirectory, manifestFilename), JSON.stringify(manifest) + '\n', { flag: 'wx' })
    await writeFile(join(temporaryDirectory, metadataFilename), JSON.stringify(metadata) + '\n', { flag: 'wx' })
    await verifyGenerationFiles(temporaryDirectory, metadata)
    await publishDirectory(temporaryDirectory, directory)
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true })
    throw error
  }
  return loadGeneration(buildRoot, manifest.generationId)
}

async function writePointer(options: GenerationManagerOptions, supervisor: GenerationSupervisor, generationId: string): Promise<void | (() => Promise<void>)> {
  return (supervisor.writePointer ?? commitGenerationPointer)(options.pointerPath, generationId)
}

function serializeTransactions<T>(action: () => Promise<T>, state: { tail: Promise<void> }): Promise<T> {
  const result = state.tail.then(action)
  state.tail = result.then(() => undefined, () => undefined)
  return result
}

export function createGenerationManager(options: GenerationManagerOptions) {
  const state = { tail: Promise.resolve() }

  return {
    stage(candidate: GenerationCandidate) {
      return serializeTransactions(() => stageGeneration(options.buildRoot, candidate), state)
    },
    publishNodeCandidate(candidate: GenerationCandidate, supervisor: GenerationSupervisor) {
      return serializeTransactions(async () => {
        const currentId = await readCurrentGeneration(options.pointerPath)
        const current = await loadGeneration(options.buildRoot, currentId)
        const manifest = parseManifest(candidate.manifest, current.manifest)
        if (manifest.generationId === currentId) return current
        const sourcePath = current.gatewayExecutablePath
        const destinationPath = sourcePath && relative(current.directory, sourcePath).split(sep).join('/')
        const next = await stageGeneration(options.buildRoot, sourcePath && destinationPath ? {
          directories: candidate.directories,
          generatedNodeFiles: candidate.generatedNodeFiles,
          nodeInputFiles: candidate.nodeInputFiles,
          ingressExecutablePath: candidate.ingressExecutablePath, ingressArtifactId: candidate.ingressArtifactId,
          manifest,
          files: [...candidate.files.filter((file) => file.destinationPath !== destinationPath), { sourcePath, destinationPath }],
          gatewayExecutablePath: destinationPath,
        } : candidate)
        return reloadNodeGeneration({ options, current, next, supervisor, writePointer: (id) => writePointer(options, supervisor, id) })
      }, state)
    },
    publishGatewayCandidate(candidate: GenerationCandidate, supervisor: GenerationSupervisor) {
      return serializeTransactions(async () => {
        const currentId = await readCurrentGeneration(options.pointerPath)
        const current = await loadGeneration(options.buildRoot, currentId)
        const next = await stageGeneration(options.buildRoot, candidate)
        if (next.manifest.generationId === currentId) return current
        return restartGatewayGeneration({ current, next, supervisor, writePointer: (id) => writePointer(options, supervisor, id) })
      }, state)
    },
    rollback(generationId: string, supervisor: GenerationSupervisor) {
      return serializeTransactions(async () => rollbackGeneration({
        options,
        generationId,
        supervisor,
        writePointer: (id) => writePointer(options, supervisor, id),
      }), state)
    },
  }
}
