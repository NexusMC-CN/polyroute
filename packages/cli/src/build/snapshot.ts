import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, matchesGlob } from 'node:path'
import { configNames, projectPath } from '../config/index.js'
import type { GenerationFile } from '../generation/build.js'

export const projectSnapshotPrefix = 'node/project/'
const excludedNames = new Set(['.git', '.polyroute', '.rescript', 'node_modules', 'coverage', 'polyroute_generated'])

/** Read the application layout without interpreting JavaScript or loading dependencies. */
export async function scanProjectSnapshot(root: string, exclude: readonly string[] = []): Promise<{ files: GenerationFile[]; directories: string[] }> {
  root = await realpath(root)
  const files: GenerationFile[] = []
  const directories: string[] = []
  async function visit(directory: string, ancestors: ReadonlySet<string>): Promise<void> {
    const canonicalDirectory = await realpath(directory)
    projectPath(root, canonicalDirectory)
    if (ancestors.has(canonicalDirectory)) throw new Error('Project snapshot contains a directory link cycle: ' + directory)
    const next = new Set([...ancestors, canonicalDirectory])
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const destinationPath = projectPath(root, path)
      if (configNames.includes(destinationPath)) continue
      if (excludedNames.has(entry.name) || /(?:^|\/)lib\/bs(?:\/|$)/.test(destinationPath)
        || exclude.some(pattern => matchesGlob(destinationPath, pattern))) continue
      const sourcePath = await realpath(path)
      projectPath(root, sourcePath)
      const info = await stat(sourcePath)
      if (info.isDirectory()) {
        directories.push(destinationPath)
        await visit(path, next)
      } else if (info.isFile()) files.push({ sourcePath, destinationPath })
      else throw new Error('Project snapshot entry is not a regular file or directory: ' + destinationPath)
    }
  }
  await visit(root, new Set())
  return { files: files.sort((a, b) => a.destinationPath < b.destinationPath ? -1 : a.destinationPath > b.destinationPath ? 1 : 0), directories: directories.sort() }
}

export async function collectProjectSnapshot(root: string, exclude: readonly string[] = []) {
  const tree = await scanProjectSnapshot(root, exclude)
  const hash = createHash('sha256').update(JSON.stringify(tree.directories))
  for (const file of tree.files) {
    file.sha256 = createHash('sha256').update(await readFile(file.sourcePath)).digest('hex')
    hash.update(JSON.stringify([file.destinationPath, file.sha256]))
  }
  return { ...tree, digest: hash.digest('hex') }
}
