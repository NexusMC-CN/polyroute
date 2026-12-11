import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { init, parse } from 'es-module-lexer'
import type { GenerationFile } from '../generation/build.js'
import { projectPath, readOptionalFile } from '../config/index.js'
import { relativeRequires } from './dependencies.js'

const moduleExtensions = new Set(['.js', '.mjs', '.cjs'])

/** Preserve the project-relative layout used by emitted module imports and resources. */
export async function collectNodeArtifacts(root: string, entries: Iterable<string>): Promise<{
  files: GenerationFile[]
  digest: string
}> {
  root = await realpath(root)
  await init
  const collected = new Map<string, Buffer>()
  const parsedModules = new Set<string>()

  async function record(path: string, isImport = false) {
    const destination = projectPath(root, path)
    const canonical = await realpath(path)
    projectPath(root, canonical)
    if (!(await stat(canonical)).isFile()) throw new Error('Node artifact is not a file: ' + destination)
    if (!collected.has(destination)) collected.set(destination, await readFile(canonical))
    if (!isImport || !moduleExtensions.has(extname(path)) || parsedModules.has(destination)) return
    parsedModules.add(destination)
    for (let directory = dirname(path);; directory = dirname(directory)) {
      const packagePath = join(directory, 'package.json')
      const contents = await readOptionalFile(packagePath)
      if (contents) collected.set(projectPath(root, packagePath), contents)
      if (directory === root) break
    }

    const source = collected.get(destination)!.toString('utf8')
    for (const name of relativeRequires(source, destination)) {
      try {
        const dependency = createRequire(path).resolve(name)
        if (extname(dependency) === '.node') throw new Error('Native Node addons cannot be staged')
        await record(dependency, true)
      } catch (error) {
        throw new Error(destination + ' cannot stage Node dependency ' + JSON.stringify(name), { cause: error })
      }
    }
    const [imports] = parse(source, destination)
    const dependencies = imports.flatMap(({ n }) => n && isRelative(n) ? [{ name: n, isImport: true }] : [])
    for (const [, , name] of source.matchAll(/\bnew\s+URL\s*\(\s*(["'])([^"'\r\n]+)\1\s*,\s*import\.meta\.url\s*\)/g)) {
      if (name && isRelative(name)) dependencies.push({ name, isImport: false })
    }
    for (const { name, isImport } of dependencies) {
      const url = new URL(name, pathToFileURL(path))
      try {
        await record(fileURLToPath(url), isImport)
      } catch (error) {
        throw new Error(destination + ' cannot stage Node dependency ' + JSON.stringify(name), { cause: error })
      }
    }
  }

  for (const entry of entries) await record(resolve(root, entry), true)
  const hash = createHash('sha256')
  const files = [...collected].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([destinationPath, contents]) => {
    hash.update(JSON.stringify([destinationPath, createHash('sha256').update(contents).digest('hex')]))
    return { destinationPath, sourcePath: resolve(root, destinationPath) }
  })
  return { files, digest: hash.digest('hex') }
}

function isRelative(name: string): boolean {
  return name.startsWith('./') || name.startsWith('../')
}
