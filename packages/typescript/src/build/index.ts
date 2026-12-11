import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const tsSource = /\.(tsx?|mts|cts)$/i
const declaration = /\.d\.(ts|mts|cts)$/i
const jsEntry = /\.(js|mjs|cjs|jsx)$/i
const nodeModules = /(?:^|[/\\])node_modules(?:[/\\]|$)/
const esModule = /^(es6|es2015|es2020|es2022|esnext)$/
const nodeModule = /^(node16|node18|node20|nodenext)$/

export interface BuildTypeScriptOptions {
  projectRoot: string
  tsconfig: string
  sourceFiles: readonly string[]
}

export interface TypeScriptBuildResult {
  entries: Map<string, string>
  files: string[]
  inputFiles: string[]
  toolchainVersion: string
}

interface CompilerConfig {
  compilerOptions: {
    rootDir?: string
    outDir?: string
    declarationDir?: string
    module?: string
    outFile?: string
    noEmit?: boolean
    emitDeclarationOnly?: boolean
    composite?: boolean
    incremental?: boolean
  }
}

function isWithin(root: string, target: string): boolean {
  const path = relative(root, target)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function checkLocation(root: string, target: string): Promise<void> {
  if (!isWithin(root, target)) throw new Error('TypeScript path is outside the project: ' + target)
  let existing = target
  for (;;) {
    const actual = await realpath(existing).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (actual) {
      if (!isWithin(root, actual)) throw new Error('TypeScript path points outside the project: ' + target)
      return
    }
    existing = dirname(existing)
  }
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

function commonSourceRoot(paths: string[], fallback: string): string {
  let root = dirname(paths[0] ?? join(fallback, 'source'))
  for (const path of paths) {
    while (!isWithin(root, path)) {
      const parent = dirname(root)
      if (parent === root) throw new Error('Cannot determine a common TypeScript source directory')
      root = parent
    }
  }
  return root
}

async function packageType(projectRoot: string, path: string): Promise<unknown> {
  let directory = dirname(path)
  while (isWithin(projectRoot, directory)) {
    const content = await readFile(join(directory, 'package.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (content !== undefined) return (JSON.parse(content) as { type?: unknown }).type
    directory = dirname(directory)
  }
}

export async function buildTypeScript(options: BuildTypeScriptOptions): Promise<TypeScriptBuildResult> {
  const projectRoot = await realpath(options.projectRoot)
  const tsconfig = resolve(projectRoot, options.tsconfig)
  const configParent = dirname(tsconfig)
  await checkLocation(projectRoot, tsconfig)

  let packagePath: string
  try {
    packagePath = createRequire(tsconfig).resolve('typescript/package.json')
  } catch (error) {
    throw new Error('Cannot resolve the project-local TypeScript compiler for ' + tsconfig, { cause: error })
  }
  const { version: toolchainVersion, bin } = JSON.parse(await readFile(packagePath, 'utf8')) as {
    version: string
    bin: { tsc: string }
  }
  const tsc = resolve(dirname(packagePath), bin.tsc)
  const baseArgs = [tsc, '--project', tsconfig, '--pretty', 'false']
  async function runCompiler(args: string[]): Promise<string> {
    try {
      const { stdout } = await execute(process.execPath, [...baseArgs, ...args], {
        cwd: projectRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      })
      return stdout
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
      const diagnostics = [failure.stdout, failure.stderr].filter(Boolean).join('\n').trim()
      throw new Error('TypeScript build failed for ' + tsconfig + '\n' + (diagnostics || failure.message), { cause: error })
    }
  }

  const { compilerOptions } = JSON.parse(await runCompiler(['--showConfig'])) as CompilerConfig
  const routeList = options.sourceFiles.join(', ')
  if (compilerOptions.noEmit || compilerOptions.emitDeclarationOnly || compilerOptions.outFile) {
    throw new Error('TypeScript routes require individual JavaScript output. Check noEmit, emitDeclarationOnly and outFile for ' + routeList)
  }
  const module = compilerOptions.module ?? ''
  if (!esModule.test(module) && !nodeModule.test(module)) {
    throw new Error('TypeScript routes require ESM output. Unsupported module setting ' + (module || '(default)') + ' for ' + routeList)
  }
  const outDir = compilerOptions.outDir && resolve(configParent, compilerOptions.outDir)
  for (const directory of [outDir, compilerOptions.declarationDir && resolve(configParent, compilerOptions.declarationDir)]) {
    if (directory) await checkLocation(projectRoot, directory)
  }

  for (const source of options.sourceFiles) {
    await checkLocation(projectRoot, resolve(projectRoot, source))
    if (!tsSource.test(source) || declaration.test(source)) {
      throw new Error('Invalid TypeScript route implementation: ' + source)
    }
  }

  // An up-to-date project may emit only its build info. Use isolated build info
  // to make tsc report fresh output for every build without replacing user caches.
  const cache = compilerOptions.incremental || compilerOptions.composite
    ? await mkdtemp(join(tmpdir(), 'polyroute-tsbuildinfo-'))
    : undefined
  let output: string
  try {
    const args = ['--listFiles', '--listEmittedFiles']
    if (cache) args.push('--tsBuildInfoFile', join(cache, 'preview.tsbuildinfo'))
    output = await runCompiler(args)
  } finally {
    if (cache) await rm(cache, { recursive: true, force: true })
  }

  const inputs: string[] = []
  const outputs = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('TSFILE: ')) {
      const path = resolve(projectRoot, line.slice('TSFILE: '.length))
      if (cache && isWithin(cache, path)) continue
      await checkLocation(projectRoot, path)
      if (!(await stat(path)).isFile()) throw new Error('TypeScript did not produce a file at ' + path)
      outputs.set(pathKey(path), path)
    } else if (isAbsolute(line)) {
      inputs.push(resolve(line))
    }
  }

  const inputKeys = new Set(inputs.map(pathKey))
  const useConfigRoot = compilerOptions.composite || Number.parseInt(toolchainVersion, 10) >= 6
  const rootDir = compilerOptions.rootDir
    ? resolve(configParent, compilerOptions.rootDir)
    : useConfigRoot
      ? configParent
      : commonSourceRoot(
        inputs.filter(path => !nodeModules.test(path) && !declaration.test(path) && (tsSource.test(path) || jsEntry.test(path))),
        configParent,
      )

  const entries = new Map<string, string>()
  for (const source of options.sourceFiles) {
    const path = resolve(projectRoot, source)
    // Intersect the compiler-reported input and output sets with tsc's layout
    // rules. In particular, a stale output with the expected name cannot pass.
    const location = outDir ? resolve(outDir, relative(rootDir, path)) : path
    const suffixes = /\.mts$/i.test(path) ? ['.mjs'] : /\.cts$/i.test(path) ? ['.cjs'] : ['.js', '.jsx']
    const matches = suffixes
      .map(suffix => outputs.get(pathKey(location.replace(tsSource, suffix))))
      .filter((match): match is string => match !== undefined)
    const [entry] = matches
    if (!inputKeys.has(pathKey(path)) || !entry || matches.length !== 1) {
      throw new Error('Cannot match TypeScript route to compiler-emitted JavaScript: ' + source)
    }

    const extension = entry.slice(entry.lastIndexOf('.'))
    const nodeJsModule = extension === '.js' && await packageType(projectRoot, entry) === 'module'
      && (!nodeModule.test(module) || await packageType(projectRoot, path) === 'module')
    if (extension !== '.mjs' && !nodeJsModule) {
      throw new Error('TypeScript route must emit Node-loadable ESM: ' + source + ' -> ' + entry)
    }
    entries.set(source, relative(projectRoot, entry).split(sep).join('/'))
  }
  return {
    entries,
    files: [...outputs.values()].map(path => relative(projectRoot, path).split(sep).join('/')).sort(),
    inputFiles: inputs.filter(path => isWithin(projectRoot, path) && !nodeModules.test(path))
      .map(path => relative(projectRoot, path).split(sep).join('/')).sort(),
    toolchainVersion,
  }
}
