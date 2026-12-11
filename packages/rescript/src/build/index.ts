import { execFile } from 'node:child_process'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const routeName = /^route_([A-Z][A-Za-z0-9_]*)\.res$/

export interface BuildReScriptOptions {
  projectRoot: string
  sourceFiles: readonly string[]
  configPath?: string
}

export interface ReScriptBuildResult {
  entries: Map<string, string>
  files: string[]
  inputFiles: string[]
  toolchainVersion: string
}

function projectPath(projectRoot: string, path: string): string {
  const result = relative(projectRoot, path)
  if (isAbsolute(result) || result === '..' || result.startsWith('..' + sep)) {
    throw new Error('ReScript path is outside the project: ' + path)
  }
  return result.split(sep).join('/')
}

async function parseJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error('Cannot read ReScript JSON: ' + path, { cause: error })
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function outputIsFile(projectRoot: string, path: string): Promise<void> {
  const actual = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('Missing compiler-emitted ReScript file: ' + path, { cause: error })
    throw error
  })
  projectPath(projectRoot, actual)
  if (!(await stat(actual)).isFile()) throw new Error('Invalid compiler-emitted ReScript file: ' + path)
}

export async function buildReScript(options: BuildReScriptOptions): Promise<ReScriptBuildResult> {
  const projectRoot = await realpath(options.projectRoot)
  const configPath = resolve(projectRoot, options.configPath ?? 'rescript.json')
  if (configPath !== join(projectRoot, 'rescript.json')) {
    throw new Error('ReScript preview requires the project root rescript.json: ' + configPath)
  }
  const context = configPath + ' (' + options.sourceFiles.join(', ') + ')'
  const config = await parseJson(configPath)
  if (!isObject(config)) throw new Error('Invalid ReScript project configuration: ' + context)
  if (config.namespace !== undefined && config.namespace !== false) {
    throw new Error('ReScript preview requires a project without a namespace: ' + context)
  }
  const specs = Array.isArray(config['package-specs']) ? config['package-specs'] : [config['package-specs']]
  const [spec] = specs
  if (specs.length !== 1 || !isObject(spec) || spec.module !== 'esmodule' || spec['in-source'] !== true) {
    throw new Error('ReScript preview requires a single in-source esmodule output: ' + context)
  }

  const sources = new Map<string, string>()
  const moduleNames = new Map<string, string>()
  for (const source of options.sourceFiles) {
    const path = resolve(projectRoot, source)
    const name = routeName.exec(basename(path))?.[1]
    if (!name) throw new Error('ReScript routes require route_<UniqueModuleName>.res: ' + source)
    const relativePath = projectPath(projectRoot, path)
    const existing = moduleNames.get(name.toLowerCase())
    if (existing) throw new Error('Duplicate ReScript route module ' + name + ': ' + existing + ' and ' + source)
    projectPath(projectRoot, await realpath(path))
    sources.set(source, relativePath)
    moduleNames.set(name.toLowerCase(), source)
  }

  let packagePath: string
  try {
    packagePath = createRequire(configPath).resolve('rescript/package.json')
  } catch (error) {
    throw new Error('Cannot resolve the project-local ReScript compiler for ' + context, { cause: error })
  }
  const { version: toolchainVersion, bin } = await parseJson(packagePath) as {
    version: string
    bin: { rescript: string }
  }
  const compiler = resolve(dirname(packagePath), bin.rescript)
  async function runCompiler(args: string[]): Promise<string> {
    try {
      const { stdout } = await execute(process.execPath, [compiler, ...args], {
        cwd: projectRoot,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      })
      return stdout
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
      const diagnostics = [failure.stdout, failure.stderr].filter(Boolean).join('\n').replace(/\x1b\[[0-9;]*m/g, '').trim()
      throw new Error('ReScript ' + args.join(' ') + ' failed for ' + context + '\n' + (diagnostics || failure.message), { cause: error })
    }
  }

  await runCompiler(['build'])
  const buildRoot = join(projectRoot, 'lib/bs')
  const recorded = await parseJson(join(buildRoot, '.sourcedirs.json'))
  if (!isObject(recorded) || !Array.isArray(recorded.dirs)) {
    throw new Error('Cannot discover ReScript compiler output directories for ' + context)
  }
  // The verified ReScript 12 build records source directories and mirrors
  // compiled modules under lib/bs. compiler-args alone also describes files
  // excluded by sources, so check actual compiled modules before accepting it.
  const compiledSources = new Set<string>()
  for (const directory of recorded.dirs) {
    if (typeof directory !== 'string' || isAbsolute(directory)) {
      throw new Error('Invalid ReScript source directory reported by the compiler: ' + directory)
    }
    const original = resolve(projectRoot, directory)
    projectPath(projectRoot, original)
    const mirrored = resolve(buildRoot, directory)
    projectPath(buildRoot, mirrored)
    const artifacts = await readdir(mirrored).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const artifact of artifacts) {
      if (artifact.endsWith('.cmj')) {
        compiledSources.add(projectPath(projectRoot, join(original, basename(artifact, '.cmj') + '.res')))
      }
    }
  }

  const entries = new Map<string, string>()
  let outputSuffix: string | undefined
  for (const [source, relativePath] of sources) {
    if (!compiledSources.has(relativePath)) throw new Error('ReScript did not compile route: ' + source)
    const uniqueName = routeName.exec(basename(relativePath))![1]!.toLowerCase()
    const compilerName = basename(relativePath, '.res').toLowerCase()
    for (const compiled of compiledSources) {
      if (compiled === relativePath) continue
      const name = basename(compiled, '.res').toLowerCase()
      if (name === uniqueName || name === compilerName) {
        throw new Error(source + ': ReScript route module is not unique; conflicts with ' + compiled)
      }
    }
    const compilerInfo = JSON.parse(await runCompiler(['compiler-args', relativePath])) as { compiler_args?: unknown }
    const args = compilerInfo.compiler_args
    if (!Array.isArray(args)) throw new Error('Missing ReScript compiler arguments for ' + source)
    const outputs = args.flatMap((arg, index) => arg === '-bs-package-output' ? [args[index + 1]] : [])
    const [format, directory, suffix, extra] = typeof outputs[0] === 'string' ? outputs[0].split(':') : []
    if (outputs.length !== 1 || format !== 'esmodule' || directory === undefined
      || resolve(projectRoot, directory) !== dirname(resolve(projectRoot, relativePath))
      || !suffix || !/^[a-zA-Z0-9_.-]*\.(?:js|mjs)$/.test(suffix) || extra !== undefined
      || (outputSuffix && outputSuffix !== suffix)) {
      throw new Error('Unsupported ReScript compiler output for ' + source + ': ' + outputs.join(', '))
    }
    const absoluteEntry = join(projectRoot, directory, basename(relativePath, '.res') + suffix)
    await outputIsFile(projectRoot, absoluteEntry)
    entries.set(source, projectPath(projectRoot, absoluteEntry))
    outputSuffix = suffix
  }

  const files: string[] = []
  if (outputSuffix) {
    for (const source of compiledSources) {
      const entry = source.slice(0, -'.res'.length) + outputSuffix
      await outputIsFile(projectRoot, join(projectRoot, entry))
      files.push(entry)
    }
  }

  const inputFiles = [...compiledSources]
  for (const source of compiledSources) {
    const signature = source + 'i'
    const details = await stat(join(projectRoot, signature)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (details?.isFile()) inputFiles.push(signature)
  }
  return { entries, files: files.sort(), inputFiles: inputFiles.sort(), toolchainVersion }
}
