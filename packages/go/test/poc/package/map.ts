import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const readGoImports = fileURLToPath(new URL('../read-go-imports/main.go', import.meta.url))
const goMetaPackages = new Set(['std', 'cmd', 'tool', 'work', 'all'])

interface ModuleContext {
  moduleRoot: string
  modulePath: string
}

interface RouteSource {
  sourceDir: string
  routeId: string
}

function safeDirectorySegment(segment: string): boolean {
  // Reject Windows drive/stream syntax and names that can alias a different path.
  return segment !== '' && !/[<>:"\\|?*\u0000-\u001f]/.test(segment) &&
    !/[. ]$/.test(segment) && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)
}

function isGoImportPath(path: string): boolean {
  // Match the path syntax checked by Go's module.CheckImportPath.
  return !path.startsWith('-') && path.split('/').every((segment) => {
    const [basename = ''] = segment.split('.', 1)
    return /^[a-zA-Z0-9_.~+-]+$/.test(segment) &&
      safeDirectorySegment(segment) && !/~[0-9]+$/.test(basename)
  })
}

async function pathEntry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function checkDirectories(
  moduleRoot: string,
  segments: string[],
  errorMessage: string,
  allowMissing = false,
): Promise<void> {
  let current = moduleRoot
  for (const segment of segments) {
    current = join(current, segment)
    const entry = await pathEntry(current)
    if (!entry && allowMissing) return
    if (!entry?.isDirectory() || await pathEntry(join(current, 'go.mod'))) {
      throw new Error(errorMessage + ': ' + current)
    }
  }
}

async function readPackageFiles(source: string, segments: string[] = []): Promise<string[]> {
  const entries = await readdir(join(source, ...segments), { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const child = [...segments, entry.name]
    if (entry.isDirectory()) {
      files.push(...await readPackageFiles(source, child))
    } else if (!entry.isFile()) {
      throw new Error('Unsupported route package entry: ' + child.join('/'))
    } else if (entry.name === 'go.mod' || entry.name === 'go.work') {
      throw new Error('Nested module or workspace in Go route package: ' + child.join('/'))
    } else if (entry.name.endsWith('.go') && segments.length > 0) {
      throw new Error('Route subpackages are unsupported: ' + child.join('/'))
    } else if (!entry.name.endsWith('_test.go')) {
      files.push(child.join('/'))
    }
  }
  return files
}

function allowedRoot(modulePath: string, imports: Record<string, string[]>): string {
  let root = ''
  for (const [source, paths] of Object.entries(imports)) {
    for (const path of paths) {
      if (path === 'C') throw new Error('Preview does not support cgo: ' + source)
      if (!isGoImportPath(path) || goMetaPackages.has(path)) {
        throw new Error('Unsupported Go import path ' + path + ': ' + source)
      }
      if (!path.startsWith(modulePath + '/')) continue
      const segments = path.slice(modulePath.length + 1).split('/')
      const internal = segments.lastIndexOf('internal')
      if (internal < 0) continue
      const candidate = segments.slice(0, internal).join('/')
      if (root === '' || candidate.startsWith(root + '/')) {
        root = candidate
      } else if (candidate !== '' && root !== candidate && !root.startsWith(candidate + '/')) {
        throw new Error('Disjoint Go internal roots: ' + root + ', ' + candidate)
      }
    }
  }
  return root
}

async function planPackage({ moduleRoot, modulePath }: ModuleContext, sourceDir: string, goPackageKey: string) {
  const sourceSegments = sourceDir.split('/')
  if (!sourceSegments.every(safeDirectorySegment)) {
    throw new Error('Unsafe route source path: ' + sourceDir)
  }
  await checkDirectories(moduleRoot, sourceSegments, 'Unsafe route source directory')
  const source = join(moduleRoot, ...sourceSegments)
  const files = await readPackageFiles(source)
  const goFiles = files.filter((file) => file.endsWith('.go'))
  if (goFiles.length === 0) throw new Error('No Go source files in route package: ' + sourceDir)
  const { stdout } = await exec(
    'go',
    ['run', readGoImports, '--', ...goFiles.map((file) => join(source, file))],
    {
      cwd: moduleRoot,
      env: { ...process.env, GOOS: '', GOARCH: '', GOFLAGS: '', GOTOOLCHAIN: 'local', GOWORK: 'off' },
      timeout: 100_000,
      windowsHide: true,
    },
  )
  const imports = JSON.parse(stdout) as Record<string, string[]>
  const root = allowedRoot(modulePath, imports)
  const rootSegments = root === '' ? [] : root.split('/')
  if (rootSegments.some((segment) => segment.startsWith('.'))) {
    throw new Error('Unsafe generated Go package path: ' + root)
  }
  const generatedParent = [...rootSegments, 'polyroute_generated', 'routes']
  await checkDirectories(moduleRoot, rootSegments, 'Unsafe generated Go package directory')
  await checkDirectories(moduleRoot, generatedParent, 'Unsafe generated Go package directory', true)
  const relativePackageDir = [...generatedParent, goPackageKey]
  const packageDir = join(moduleRoot, ...relativePackageDir)
  if (await pathEntry(packageDir)) throw new Error('Go package target already exists: ' + packageDir)
  const importPath = [modulePath, ...relativePackageDir].join('/')
  return { source, files, result: { goPackageKey, packageDir, importPath } }
}

export async function projectRoutePackages(
  { moduleRoot, modulePath, routes }: ModuleContext & { routes: RouteSource[] },
) {
  if (!isAbsolute(moduleRoot) || !(await pathEntry(moduleRoot))?.isDirectory()) {
    throw new Error('Unsafe Go module directory: ' + moduleRoot)
  }
  if (!isGoImportPath(modulePath)) {
    throw new Error('Unsupported Go module path: ' + modulePath)
  }
  const keys = new Set<string>()
  const plans = []
  for (const { sourceDir, routeId } of routes) {
    const goPackageKey = 'route_' + createHash('sha256').update(routeId).digest('hex').slice(0, 16)
    if (keys.has(goPackageKey)) throw new Error('Go package key collision: ' + goPackageKey)
    keys.add(goPackageKey)
    plans.push(await planPackage({ moduleRoot, modulePath }, sourceDir, goPackageKey))
  }
  for (const { source, files, result: { packageDir } } of plans) {
    await mkdir(dirname(packageDir), { recursive: true })
    await mkdir(packageDir)
    for (const file of files) {
      const destination = join(packageDir, file)
      await mkdir(dirname(destination), { recursive: true })
      await copyFile(join(source, file), destination)
    }
  }
  return plans.map(({ result }) => result)
}

export async function projectRoutePackage({ moduleRoot, modulePath, sourceDir, routeId }: ModuleContext & RouteSource) {
  const [result] = await projectRoutePackages({ moduleRoot, modulePath, routes: [{ sourceDir, routeId }] })
  if (!result) throw new Error('Expected a projected Go package')
  return result
}
