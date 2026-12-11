import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { PluginDescriptor } from '@nexusmc/polyroute-plugin'
import type { GenerationFile } from '../generation/build.js'
import { projectPath } from '../config/index.js'
import { collectNodeArtifacts } from './artifact.js'

export interface PluginResources {
  descriptors: PluginDescriptor[]
  files: GenerationFile[]
  inputFiles: string[]
  digest: string
}

function isRelativeModule(module: string): boolean {
  return module.startsWith('./') || module.startsWith('../')
}

function assertContained(root: string, candidate: string, label: string): string {
  const path = relative(root, candidate)
  if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) {
    throw new Error(label + ' resolves outside the project')
  }
  return path
}

export async function collectPluginResources(root: string, plugins: readonly PluginDescriptor[]): Promise<PluginResources> {
  const rootPath = await realpath(root)
  const files: GenerationFile[] = []
  const inputFiles = new Set<string>()
  const descriptors: PluginDescriptor[] = []
  const hash = createHash('sha256')

  for (const [index, plugin] of plugins.entries()) {
    let module = plugin.module
    const includes: Record<string, string> = {}
    for (const [optionKey, includePath] of Object.entries(plugin.includes ?? {})) {
      const sourceRoot = resolve(rootPath, includePath)
      const canonicalRoot = await realpath(sourceRoot)
      const sourceRelative = assertContained(rootPath, canonicalRoot, 'Plugin ' + plugin.name + ' include ' + optionKey)
      const metadata = await lstat(sourceRoot)
      if (metadata.isSymbolicLink()) throw new Error('Plugin ' + plugin.name + ' include ' + optionKey + ' cannot be a symbolic link')

      const destinationRoot = 'node/plugin-includes/' + index + '/' + optionKey.replaceAll('.', '/')
      includes[optionKey] = destinationRoot
      const collected: Array<{ absolutePath: string; relativePath: string }> = []
      if (metadata.isDirectory()) {
        async function visit(directory: string, relativeDirectory: string): Promise<void> {
          const entries = await readdir(directory, { withFileTypes: true })
          entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
          for (const entry of entries) {
            const absolutePath = resolve(directory, entry.name)
            const childRelative = relativeDirectory ? relativeDirectory + '/' + entry.name : entry.name
            const childMetadata = await lstat(absolutePath)
            if (childMetadata.isSymbolicLink()) {
              throw new Error('Plugin ' + plugin.name + ' include ' + optionKey + ' contains symbolic link ' + childRelative)
            }
            const canonicalPath = await realpath(absolutePath)
            assertContained(rootPath, canonicalPath, 'Plugin ' + plugin.name + ' include ' + optionKey)
            if (childMetadata.isDirectory()) await visit(absolutePath, childRelative)
            else if (childMetadata.isFile()) collected.push({ absolutePath, relativePath: childRelative })
          }
        }
        await visit(canonicalRoot, '')
      } else if (metadata.isFile()) {
        collected.push({ absolutePath: canonicalRoot, relativePath: basename(sourceRoot) })
      } else {
        throw new Error('Plugin ' + plugin.name + ' include ' + optionKey + ' must be a file or directory')
      }
      if (collected.length === 0) throw new Error('Plugin ' + plugin.name + ' include ' + optionKey + ' is empty')
      for (const item of collected) {
        const source = projectPath(rootPath, item.absolutePath)
        const destinationPath = destinationRoot + '/' + item.relativePath
        const contents = await readFile(item.absolutePath)
        inputFiles.add(source)
        files.push({ sourcePath: item.absolutePath, destinationPath })
        hash.update(JSON.stringify([source, destinationPath, createHash('sha256').update(contents).digest('hex')]))
      }
      hash.update(JSON.stringify(['include-root', sourceRelative, destinationRoot]))
    }

    if (isRelativeModule(plugin.module)) {
      const localArtifacts = await collectNodeArtifacts(rootPath, [plugin.module])
      const entry = plugin.module.startsWith('./') ? plugin.module.slice(2) : plugin.module
      const modulePrefix = 'node/plugin-modules/' + index + '/'
      for (const artifact of localArtifacts.files) {
        files.push({ sourcePath: artifact.sourcePath, destinationPath: modulePrefix + artifact.destinationPath })
        inputFiles.add(artifact.destinationPath)
      }
      module = 'polyroute-generation:' + modulePrefix + entry
      hash.update(JSON.stringify(['local-plugin-module', plugin.module, localArtifacts.digest, module]))
    }

    descriptors.push({
      ...plugin,
      module,
      ...(Object.keys(includes).length === 0 ? {} : { includes }),
    })
  }

  return {
    descriptors,
    files,
    inputFiles: [...inputFiles].sort(),
    digest: hash.digest('hex'),
  }
}
