import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { init, parse } from 'es-module-lexer'
import type { GenerationFile } from '../generation/build.js'
import { projectPath, readOptionalFile } from '../config/index.js'
import { relativeRequires } from './dependencies.js'
import { collectProjectSnapshot } from './snapshot.js'

const moduleExtensions = new Set(['.js', '.mjs', '.cjs'])

/** Preserve the project-relative layout used by emitted module imports and resources. */
export async function collectNodeArtifacts(root: string, entries: Iterable<string>, options: { snapshot?: boolean; exclude?: readonly string[] } = {}): Promise<{
  files: GenerationFile[]
  directories?: string[]
  digest: string
}> {
  root = await realpath(root)
  if (options.snapshot) {
    const snapshot = await collectProjectSnapshot(root, options.exclude)
    const files = new Set(snapshot.files.map(file => file.destinationPath))
    for (const entry of entries) {
      const path = projectPath(root, resolve(root, entry))
      if (!files.has(path)) throw new Error('Required Node entry is excluded or missing from the project snapshot: ' + path)
    }
    return snapshot
  }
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
    let packageType: unknown
    let hasPackageScope = false
    for (let directory = dirname(path);; directory = dirname(directory)) {
      const packagePath = join(directory, 'package.json')
      const contents = await readOptionalFile(packagePath)
      if (contents) {
        await record(packagePath)
        if (!hasPackageScope) {
          packageType = (JSON.parse(contents.toString('utf8').replace(/^\ufeff/, '')) as { type?: unknown }).type
          hasPackageScope = true
        }
      }
      if (directory === root) break
    }

    const source = collected.get(destination)!.toString('utf8')
    const extension = extname(path)
    const sourceType = extension === '.mjs' ? 'module' : extension === '.cjs' ? 'script'
      : packageType === 'module' ? 'module' : packageType === 'commonjs' ? 'script' : 'unambiguous'
    for (const name of relativeRequires(source, destination, sourceType)) {
      try {
        const requireFromModule = createRequire(path)
        const dependency = requireFromModule.resolve(name)
        const requested = resolve(dirname(path), name)
        if ((await stat(requested).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
        }))?.isDirectory()) {
          // The package main can resolve to JSON or outside this directory. Keep
          // its metadata only when Node selected directory resolution over a file.
          let directoryTarget: string | undefined
          try { directoryTarget = requireFromModule.resolve(name.replace(/\/$/, '') + '/') } catch {}
          if (directoryTarget === dependency) {
            const metadata = join(requested, 'package.json')
            if (await readOptionalFile(metadata)) await record(metadata)
          }
        }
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
