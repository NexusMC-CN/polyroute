import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { projectRoutePackage, projectRoutePackages } from './package/map.js'

const exec = promisify(execFile)
const fixture = fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url))
const modulePath = 'fixture.example/mapping-app'
const sourceDir = 'src/routes/users/[id]'
const routeId = 'go.user-by-id'

async function withFixture(run: (moduleRoot: string) => Promise<void>) {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), 'polyroute-go-poc-')))
  const moduleRoot = join(temporaryRoot, 'app')
  try {
    await cp(fixture, moduleRoot, { recursive: true })
    await run(moduleRoot)
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function runProbe(binary: string, moduleRoot: string) {
  const child = spawn(binary, [], { cwd: moduleRoot, stdio: ['ignore', 'pipe', 'inherit'] })
  const closed = once(child, 'close').catch(() => undefined)
  const lines = createInterface({ input: child.stdout })
  const deadline = AbortSignal.timeout(10_000)
  try {
    const [address] = await Promise.race([
      once(lines, 'line', { signal: deadline }),
      closed.then(() => {
        throw new Error('Go probe exited before reporting its address')
      }),
    ])
    expect(address).toMatch(/^127\.0\.0\.1:\d+$/)
    const response = await fetch('http://' + address + '/users/42', { signal: deadline })
    expect(response.status).toBe(200)
    return await response.text()
  } finally {
    lines.close()
    child.kill()
    await closed
  }
}

it('compiles and serves a complete dynamic route package in its Go workspace', async () => {
  await withFixture(async (moduleRoot) => {
    const goMod = join(moduleRoot, 'go.mod')
    const goWork = join(moduleRoot, 'go.work')
    const originalModuleFiles = await Promise.all([readFile(goMod), readFile(goWork)])
    const options = {
      cwd: moduleRoot,
      env: {
        ...process.env,
        GOOS: '',
        GOARCH: '',
        GOFLAGS: '',
        GOTOOLCHAIN: 'local',
        GOWORK: goWork,
        GOPROXY: 'off',
      },
      timeout: 100_000,
      windowsHide: true,
    }
    const { stdout } = await exec('go', ['list', '-m', '-f', '{{.Path}}'], options)
    expect(stdout.trim()).toBe(modulePath)

    const { packageDir, importPath } = await projectRoutePackage({
      moduleRoot,
      modulePath: stdout.trim(),
      sourceDir,
      routeId,
    })
    expect(importPath).toMatch(
      /^fixture\.example\/mapping-app\/src\/polyroute_generated\/routes\/route_[a-f0-9]{16}$/,
    )
    expect((await readdir(packageDir)).sort()).toEqual([
      'assets', 'helper.go', 'route.go', 'route_linux.go', 'route_other.go', 'route_windows.go',
    ])

    const probeSource = join(moduleRoot, 'probe', 'main.go')
    const probeTemplate = await readFile(probeSource, 'utf8')
    await writeFile(
      probeSource,
      probeTemplate.replace(
        'fixture.example/mapping-app/src/polyroute_generated/routes/route_0000000000000000',
        importPath,
      ),
    )
    const binary = join(moduleRoot, process.platform === 'win32' ? 'probe.exe' : 'probe-bin')
    await exec('go', ['build', '-o', binary, './probe'], options)
    const platform = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'other'
    expect((await runProbe(binary, moduleRoot)).replaceAll('\r\n', '\n')).toBe(
      'id=42;helper=same-package-helper;guard=root-internal;audit=nested-internal;' +
      'workspace=workspace-dependency;schema={"type":"user"}\n;platform=' + platform,
    )
    expect(await Promise.all([readFile(goMod), readFile(goWork)])).toEqual(originalModuleFiles)
  })
}, 120_000)

it.each([
  ['absolute path', (root: string) => join(root, sourceDir)],
  ['path traversal', () => 'src/routes/users/../users/[id]'],
  ['parent directory', () => '../mapping-app'],
])('rejects an unsafe route source (%s) before writing packages', async (_, path) => {
  await withFixture(async (moduleRoot) => {
    await expect(projectRoutePackage({ moduleRoot, modulePath, sourceDir: path(moduleRoot), routeId }))
      .rejects.toThrow(/unsafe route source/i)
    expect(await readdir(moduleRoot)).not.toContain('polyroute_generated')
    expect(await readdir(join(moduleRoot, 'src'))).not.toContain('polyroute_generated')
  })
})

it.each([
  ['incompatible internal roots', '"fixture.example/mapping-app/left/internal/a"; "fixture.example/mapping-app/right/internal/b"', /disjoint Go internal roots/i],
  ['dot-prefixed target', '"fixture.example/mapping-app/.hidden/internal/a"', /unsafe generated Go package path/i],
  ['cgo in a route', '"C"', /cgo.*route\.go/i],
  ['imports that need rewriting', '"fixture.example/mapping-app/src/routes/users/[id]/support"', /unsupported Go import path/i],
  ['malformed Go import with a short-name suffix', '"fixture.example/mapping-app/src/internal/probe~1"', /unsupported Go import path.*probe~1/i],
  ['malformed Go import with a short-name suffix before an extension', '"fixture.example/mapping-app/src/internal/probe~12.json"', /unsupported Go import path.*probe~12\.json/i],
  ['malformed Go import starting with a dash', '"-fixture.example/pkg"', /unsupported Go import path.*-fixture\.example/i],
  ['malformed Go import naming a meta-package', '"std"', /unsupported Go import path.*std/i],
])('rejects %s before writing packages', async (_, imports, diagnostic) => {
  await withFixture(async (moduleRoot) => {
    await writeFile(join(moduleRoot, sourceDir, 'route.go'), 'package usersapi\nimport (' + imports + ')\n')
    const previousRoot = await readdir(moduleRoot)
    await expect(projectRoutePackage({ moduleRoot, modulePath, sourceDir, routeId }))
      .rejects.toThrow(diagnostic)
    expect(await readdir(moduleRoot)).toEqual(previousRoot)
    expect(await readdir(join(moduleRoot, 'src'))).not.toContain('polyroute_generated')
  })
}, 120_000)

it('rejects a nested Go subpackage without copying any source files', async () => {
  await withFixture(async (moduleRoot) => {
    const nested = join(moduleRoot, sourceDir, 'support')
    await mkdir(nested)
    await writeFile(join(nested, 'helper.go'), 'package support\n')
    await expect(projectRoutePackage({ moduleRoot, modulePath, sourceDir, routeId }))
      .rejects.toThrow(/subpackage.*support\/helper\.go/i)
    expect(await readdir(join(moduleRoot, 'src'))).not.toContain('polyroute_generated')
  })
})

it('preflights colliding package keys across the entire mapping batch', async () => {
  await withFixture(async (moduleRoot) => {
    await expect(projectRoutePackages({
      moduleRoot,
      modulePath,
      routes: [{ sourceDir, routeId }, { sourceDir, routeId }],
    })).rejects.toThrow(/Go package key collision/i)
    expect(await readdir(join(moduleRoot, 'src'))).not.toContain('polyroute_generated')
  })
}, 120_000)

it('preserves an existing mapped package when the target key is already occupied', async () => {
  await withFixture(async (moduleRoot) => {
    const input = { moduleRoot, modulePath, sourceDir, routeId }
    const { packageDir } = await projectRoutePackage(input)
    const preserved = await readFile(join(packageDir, 'route.go'))
    await writeFile(join(moduleRoot, sourceDir, 'route.go'), 'package usersapi\n// changed\n')
    // Retain the nested internal root so both projections address the same target.
    await writeFile(join(moduleRoot, sourceDir, 'helper.go'), 'package usersapi\nimport _ "fixture.example/mapping-app/src/internal/audit"\n')
    await expect(projectRoutePackage(input)).rejects.toThrow(/Go package target already exists/i)
    expect(await readFile(join(packageDir, 'route.go'))).toEqual(preserved)
  })
}, 120_000)

it('rejects generated paths through a symbolic link', async () => {
  await withFixture(async (moduleRoot) => {
    const untouched = join(moduleRoot, 'outside-generated-tree')
    await mkdir(untouched)
    await symlink(untouched, join(moduleRoot, 'src', 'polyroute_generated'), 'junction')
    await expect(projectRoutePackage({ moduleRoot, modulePath, sourceDir, routeId }))
      .rejects.toThrow(/unsafe generated Go package directory/i)
    expect(await readdir(untouched)).toEqual([])
  })
}, 120_000)

it('places routes with no local internal imports at the module root using an opaque package key', async () => {
  await withFixture(async (moduleRoot) => {
    await writeFile(join(moduleRoot, sourceDir, 'route.go'), 'package usersapi\n')
    const { importPath, packageDir, goPackageKey } = await projectRoutePackage({
      moduleRoot, modulePath, sourceDir, routeId: '../../.polyroute',
    })
    expect(importPath).toMatch(/^fixture\.example\/mapping-app\/polyroute_generated\/routes\/route_[a-f0-9]{16}$/)
    expect(packageDir).toBe(join(moduleRoot, 'polyroute_generated', 'routes', goPackageKey))
    expect(await readdir(moduleRoot)).not.toContain('.polyroute')
  })
}, 120_000)
