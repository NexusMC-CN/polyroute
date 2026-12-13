import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { mapGoRoutePackage, mapGoRoutePackages, readGoRouteMethods, removeGeneratedDirectories } from '../../src/package/map.js'

const fixture = fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url))
const sourcePath = 'src/routes/users/[id]/route.go'

async function withFixture(run: (root: string) => Promise<void>) {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'polyroute-go-map-'))
  const root = join(temporaryRoot, 'app')
  try {
    await cp(fixture, root, { recursive: true })
    await run(root)
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 })
  }
}

it('projects a complete route package and returns a safe Go import path', async () => {
  await withFixture(async (root) => {
    const [mapped] = await mapGoRoutePackages(root, [{ routeId: 'go.users.by-id', sourcePath }])
    expect(mapped).toMatchObject({
      modulePath: 'fixture.example/mapping-app',
      packageName: 'usersapi',
      goPackageKey: expect.stringMatching(/^route_[a-f0-9]{16}$/),
    })
    expect(mapped?.importPath).toMatch(/^fixture\.example\/mapping-app\/src\/polyroute_generated\/staging\/build_[a-f0-9]{32}\/routes\/route_[a-f0-9]{16}$/)
    const files = await readdir(mapped!.packageDir)
    expect(files).toContain('helper.go')
    expect(files).toContain('route_linux.go')
    expect(files).toContain('assets')
    expect(files).not.toContain('route_test.go')
  })
}, 120_000)

it('maps one Go package once when a route registers multiple methods', async () => {
  await withFixture(async (root) => {
    const mapped = await mapGoRoutePackages(root, [
      { routeId: 'route.1', sourcePath },
      { routeId: 'route.1', sourcePath },
    ])
    expect(mapped).toHaveLength(1)
    expect(mapped[0]?.packageDigest).toMatch(/^[a-f0-9]{64}$/)
  })
}, 120_000)

it('isolates repeated mappings and cleans only the selected build staging', async () => {
  await withFixture(async (root) => {
    const route = { routeId: 'go.users', sourcePath }
    const [first, second] = await Promise.all([mapGoRoutePackage(root, route), mapGoRoutePackage(root, route)])
    expect(first.packageDir).not.toBe(second.packageDir)
    expect(first.goPackageKey).toBe(second.goPackageKey)
    expect(first.packageDigest).toBe(second.packageDigest)
    await removeGeneratedDirectories(root, [first.packageDir])
    expect(await readFile(join(second.packageDir, 'route.go'), 'utf8')).toContain('package usersapi')
    const third = await mapGoRoutePackage(root, route)
    expect(third.packageDir).not.toBe(second.packageDir)
  })
}, 120_000)

it('compiles mapped packages under different valid internal roots without changing the module', async () => {
  await withFixture(async (root) => {
    const original = await readFile(join(root, 'go.mod'), 'utf8')
    await mkdir(join(root, 'other/internal/auth'), { recursive: true })
    await mkdir(join(root, 'other/routes/health'), { recursive: true })
    await writeFile(join(root, 'other/internal/auth/auth.go'), 'package auth\nconst Label = "ok"\n')
    await writeFile(join(root, 'other/routes/health/route.go'), 'package health\nimport ("net/http"; "fixture.example/mapping-app/other/internal/auth")\nfunc GET(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(auth.Label)) }\n')
    const mapped = await mapGoRoutePackages(root, [
      { routeId: 'go.users', sourcePath },
      { routeId: 'go.health', sourcePath: 'other/routes/health/route.go' },
    ])
    for (const item of mapped) {
      execFileSync('go', ['test', './' + relative(item.moduleRoot, item.packageDir).split(sep).join('/')], { cwd: item.moduleRoot, windowsHide: true })
    }
    expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(original)
  })
}, 120_000)

it('extracts the exported handlers from the Go route source', async () => {
  await withFixture(async (root) => {
    await expect(readGoRouteMethods(root, sourcePath)).resolves.toEqual(['GET', 'HEAD', 'OPTIONS', 'POST'])
  })
}, 120_000)

it('keeps a partially valid batch from being written when one route is invalid', async () => {
  await withFixture(async (root) => {
    const original = await readFile(join(root, sourcePath), 'utf8')
    await expect(mapGoRoutePackages(root, [
      { routeId: 'valid', sourcePath },
      { routeId: 'invalid', sourcePath: '../escape/route.go' },
    ])).rejects.toThrow()
    expect(await readdir(join(root, 'src'))).not.toContain('polyroute_generated')
    expect(await readFile(join(root, sourcePath), 'utf8')).toBe(original)
  })
}, 120_000)

it('rejects disabled cgo in production route mapping before creating generated files', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '0');onTestFinished(() => vi.unstubAllEnvs())
  await withFixture(async (root) => {
    await writeFile(join(root, sourcePath), 'package usersapi\nimport "C"\n')
    await expect(mapGoRoutePackage(root, { routeId: 'cgo-route', sourcePath })).rejects.toThrow(/cgo/i)
    expect(await readdir(join(root, 'src'))).not.toContain('polyroute_generated')
  })
}, 120_000)
