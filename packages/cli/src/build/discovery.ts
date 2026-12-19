import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import {
  deriveDiscoveredNodeArtifactId, deriveGenerationId, materializeNodeRouteCatalog, parseManifest, type FrozenNodeCatalog,
} from '@nexusmc-cn/polyroute-core'
import { createGenerationManager, type GenerationCandidate, type StagedGeneration } from '../generation/build.js'
import { createSupervisor } from '../runtime/supervisor.js'

export type DiscoverNode = (generation: StagedGeneration) => Promise<FrozenNodeCatalog>

async function treeDigest(directory: string): Promise<string> {
  const hash = createHash('sha256')
  async function visit(path: string): Promise<void> {
    const names = await readdir(path)
    for (const name of names.sort()) {
      const file = join(path, name)
      const info = await lstat(file)
      if (info.isSymbolicLink()) throw new Error('Discovery snapshot contains a symlink')
      if (info.isDirectory()) { hash.update(JSON.stringify(['directory', relative(directory, file).split(sep).join('/')])); await visit(file) }
      else if (info.isFile()) hash.update(JSON.stringify([relative(directory, file).split(sep).join('/'), createHash('sha256').update(await readFile(file)).digest('hex')]))
      else throw new Error('Invalid discovery snapshot entry')
    }
  }
  await visit(directory)
  return hash.digest('hex')
}

/** Execute application code only in a child against an input snapshot.
 * The snapshot child exits before final immutable paths are constructed. */
export async function discoverGeneration(
  root: string, scratch: string, namespace: string, candidate: GenerationCandidate, discover?: DiscoverNode,
): Promise<GenerationCandidate> {
  const inputRoot = join(scratch, 'discovery')
  const manager = createGenerationManager({ buildRoot: inputRoot, pointerPath: join(inputRoot, 'unused.json') })
  const input = await manager.stage(candidate)
  const before = await treeDigest(input.directory)
  const runtime = discover ? undefined : createSupervisor(root, inputRoot, message => process.stderr.write(message + '\n'))
  let catalog: FrozenNodeCatalog
  try { catalog = await (discover ?? runtime!.discover)(input) }
  finally { await runtime?.close() }
  if (await treeDigest(input.directory) !== before) throw new Error('Plugin changed discovery input snapshot')
  // Compare all copied source artifacts after child shutdown, including close hooks.
  for (const file of candidate.files) {
    const source = await readFile(file.sourcePath)
    const copy = await readFile(join(input.directory, file.destinationPath))
    if (!source.equals(copy)) throw new Error('Build inputs changed during route discovery: ' + file.destinationPath)
  }
  const routes = materializeNodeRouteCatalog(namespace, input.manifest.routes, catalog)
  const nodeArtifactId = deriveDiscoveredNodeArtifactId(input.manifest.nodeArtifactId, catalog)
  const generation = { gatewayArtifactId: input.manifest.gatewayArtifactId, goRegistryId: input.manifest.goRegistryId, nodeArtifactId, routes }
  const manifest = parseManifest({ manifestVersion: 1, generationId: deriveGenerationId({ ...generation, ingressArtifactId: candidate.ingressArtifactId }), ...generation })
  const catalogPath = join(scratch, 'catalog.json')
  await writeFile(catalogPath, JSON.stringify(catalog) + '\n', { flag: 'wx' })
  return { ...candidate, manifest, files: [
    ...candidate.files.map(file => ({ ...file, sourcePath: join(input.directory, file.destinationPath) })),
    { sourcePath: catalogPath, destinationPath: 'node/catalog.json' },
  ] }
}
