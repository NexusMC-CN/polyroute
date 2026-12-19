import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { buildGateway, createGoHandlerKey, identifyGateway } from '../../src/gateway/generate.js'
import { resolveGoBuildContext } from '../../src/gateway/module.js'
import { discoverGoRoutes } from '../../src/route/registration.js'
import { mapGoRoutePackage } from '../../src/package/map.js'

const routes = [{ id: 'go.native', sourcePath: 'src/routes/value/route.go', path: '/value', method: 'GET', handlerKey: createGoHandlerKey('go.native', 'GET'), handlerExport: 'GET' }]
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-cgo-'))
  await mkdir(join(root, 'src/routes/value'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/cgotest\n\ngo 1.26.0\n')
  await writeFile(join(root, routes[0]!.sourcePath), `package value
/*
#include "value.h"
*/
import "C"
import ("fmt";"net/http")
func GET(w http.ResponseWriter,r *http.Request){fmt.Fprint(w,int(C.answer()))}
`)
  await writeFile(join(root, 'src/routes/value/value.h'), '#include "value.inc"\nint answer(void);\n')
  await writeFile(join(root, 'src/routes/value/value.inc'), '#ifndef VALUE\n#define VALUE 41\n#endif\n')
  await writeFile(join(root, 'src/routes/value/value.c'), '#include "value.h"\nint answer(void){return VALUE;}\n')
  return root
}

async function readPublicValue(root: string, name: string, built: Awaited<ReturnType<typeof buildGateway>>, manifestRoutes: unknown[] = []) {
  const manifestPath = join(root, name + '.json')
  await writeFile(manifestPath, JSON.stringify({ manifestVersion: 1, generationId: name, nodeArtifactId: 'none', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: manifestRoutes }))
  const child = spawn(built.executablePath, ['--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-token', 'native-control', '--node-token', 'native-node'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const closed = once(child, 'exit');let stderr = '';child.stderr!.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout! })
  try {
    const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw new Error(stderr) })]) as [string]
    const { publicAddress } = JSON.parse(line) as { publicAddress: string }
    const response = await fetch('http://' + publicAddress + '/value', { signal: AbortSignal.timeout(5000) })
    expect(response.status).toBe(200)
    return { identity: built.gatewayArtifactId, value: await response.text() }
  } finally { lines.close();child.kill();await closed }
}

it('rejects a directly cgo-dependent route before staging when cgo is disabled', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '0');onTestFinished(() => vi.unstubAllEnvs())
  const root = await fixture();onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  await expect(mapGoRoutePackage(root, { routeId: 'go.native', sourcePath: routes[0]!.sourcePath })).rejects.toThrow(/CGO_ENABLED=1/)
  expect(await readdir(root)).not.toContain('polyroute_generated')
}, 120_000) // Route inspection runs a Go helper that must compile on a cold cache.

it('reports an unavailable C compiler during build preflight', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '1');vi.stubEnv('CC', 'polyroute-compiler-that-does-not-exist');onTestFinished(() => vi.unstubAllEnvs())
  const root = await fixture();onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  await expect(resolveGoBuildContext(root)).rejects.toThrow(/cgo.*compiler/i)
  expect(await readdir(join(root, 'src'))).not.toContain('polyroute_generated')
})

it.skipIf(process.env.POLYROUTE_CGO_TEST !== '1')('builds native C helpers and changes artifact identity for headers, sources and compiler flags', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '1');vi.stubEnv('CGO_CFLAGS', '-O2');onTestFinished(() => vi.unstubAllEnvs())
  const root = await fixture();onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const module = await readFile(join(root, 'go.mod'), 'utf8')
  async function buildAndRead(name: string) {
    const built = await buildGateway({ projectRoot: root, routes, outputPath: join(root, name + (process.platform === 'win32' ? '.exe' : '')) })
    return readPublicValue(root, name, built, routes.map(({ sourcePath, handlerExport: _, ...route }) => ({ ...route, source: sourcePath, language: 'go', runtime: 'go' })))
  }
  const initial = await buildAndRead('first')
  expect(initial.value).toBe('41')
  await writeFile(join(root, 'src/routes/value/value.inc'), '#ifndef VALUE\n#define VALUE 42\n#endif\n')
  const header = await buildAndRead('header')
  expect(header.identity).not.toBe(initial.identity);expect(header.value).toBe('42')
  await writeFile(join(root, 'src/routes/value/value.c'), '#include "value.h"\nint answer(void){return VALUE+1;}\n')
  expect((await identifyGateway(root, routes)).gatewayArtifactId).not.toBe(header.identity)
  vi.stubEnv('CGO_CFLAGS', '-O2 -DVALUE=50')
  const flags = await buildAndRead('flags')
  expect(flags.identity).not.toBe(header.identity);expect(flags.value).toBe('51')
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(module)
}, 240000)

it.skipIf(process.env.POLYROUTE_CGO_TEST !== '1')('refreshes cgo registrar discovery when a package-relative resource changes', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '1');onTestFinished(() => vi.unstubAllEnvs())
  const root = await mkdtemp(join(tmpdir(), 'polyroute-cgo-registrar-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(join(root, 'api/native'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/cgoregistrar\n\ngo 1.26.0\n')
  await writeFile(join(root, 'api/api.go'), `package api
/*
#include "value.h"
*/
import "C"
import ("fmt";"net/http")
type Registrar interface { Handle(string,string,http.Handler) }
func Register(r Registrar){r.Handle("GET",fmt.Sprintf("/value%d",int(C.answer())),http.NotFoundHandler())}
`)
  await writeFile(join(root, 'api/value.h'), '#include "native/value.inc"\nint answer(void);\n')
  await writeFile(join(root, 'api/value.c'), '#include "value.h"\nint answer(void){return VALUE;}\n')
  const resource = join(root, 'api/native/value.inc')
  await writeFile(resource, '#define VALUE 41\n')
  const registrations = [{ package: 'example.com/cgoregistrar/api', function: 'Register' }]
  const initial = await discoverGoRoutes(root, registrations)
  expect(initial.routes.map(route => route.path)).toEqual(['/value41'])
  await writeFile(resource, '#define VALUE 42\n')
  const changed = await discoverGoRoutes(root, registrations)
  expect(changed.routes.map(route => route.path)).toEqual(['/value42'])
  expect(changed.digest).not.toBe(initial.digest)
}, 240000)

it.skipIf(process.env.POLYROUTE_CGO_TEST !== '1')('rebuilds an imported native helper after its resource changes behind a file route', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '1');onTestFinished(() => vi.unstubAllEnvs())
  const root = await mkdtemp(join(tmpdir(), 'polyroute-cgo-helper-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(join(root, 'native/data'), { recursive: true })
  await mkdir(join(root, 'src/routes/value'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/cgohelper\n\ngo 1.26.0\n')
  await writeFile(join(root, 'native/native.go'), `package native
/*
#include "value.h"
*/
import "C"
func Value() int {return int(C.answer())}
`)
  await writeFile(join(root, routes[0]!.sourcePath), 'package value\nimport("fmt";"net/http";"example.com/cgohelper/native")\nfunc GET(w http.ResponseWriter,r *http.Request){fmt.Fprint(w,native.Value())}\n')
  await writeFile(join(root, 'native/value.h'), '#include "data/value.inc"\nint answer(void);\n')
  await writeFile(join(root, 'native/value.c'), '#include "value.h"\nint answer(void){return VALUE;}\n')
  const resource = join(root, 'native/data/value.inc')
  await writeFile(resource, '#define VALUE 41\n')
  async function buildAndRead(name: string) {
    const built = await buildGateway({ projectRoot: root, routes, outputPath: join(root, name + (process.platform === 'win32' ? '.exe' : '')) })
    return readPublicValue(root, name, built, routes.map(({ sourcePath, handlerExport: _, ...route }) => ({ ...route, source: sourcePath, language: 'go', runtime: 'go' })))
  }
  const initial = await buildAndRead('first')
  expect(initial.value).toBe('41')
  await writeFile(resource, '#define VALUE 42\n')
  const changed = await buildAndRead('changed')
  expect(changed.value).toBe('42')
  expect(changed.identity).not.toBe(initial.identity)
}, 240000)

it.skipIf(process.env.POLYROUTE_CGO_TEST !== '1')('rebuilds imported cgo middleware after a nested native resource changes without file routes', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '1');vi.stubEnv('CGO_CPPFLAGS', '-DMIDDLEWARE_BASE=40');onTestFinished(() => vi.unstubAllEnvs())
  const root = await mkdtemp(join(tmpdir(), 'polyroute-cgo-import-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(join(root, 'policy/native'), { recursive: true })
  const module = 'module example.com/cgoimport\n\ngo 1.26.0\n'
  const workspace = 'go 1.26.0\nuse .\n'
  await writeFile(join(root, 'go.mod'), module)
  await writeFile(join(root, 'go.work'), workspace)
  await writeFile(join(root, 'policy/policy.go'), `package policy
/*
#include "value.h"
*/
import "C"
import ("fmt";"net/http")
func Apply(next http.Handler) http.Handler { return http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){fmt.Fprint(w,int(C.answer()))}) }
`)
  await writeFile(join(root, 'policy/value.h'), '#include "native/value.inc"\nint answer(void);\n')
  await writeFile(join(root, 'policy/value.c'), '#include "value.h"\nint answer(void){return MIDDLEWARE_BASE+VALUE;}\n')
  const resource = join(root, 'policy/native/value.inc')
  await writeFile(resource, '#define VALUE 1\n')
  const gateway = { middleware: [{ package: 'example.com/cgoimport/policy', function: 'Apply' }] }
  async function buildAndRead(name: string) {
    const built = await buildGateway({ projectRoot: root, routes: [], gateway, outputPath: join(root, name + (process.platform === 'win32' ? '.exe' : '')) })
    return readPublicValue(root, name, built)
  }
  const initial = await buildAndRead('first')
  expect(initial.value).toBe('41')
  expect((await identifyGateway(root, [], { gateway })).gatewayArtifactId).toBe(initial.identity)
  await writeFile(resource, '#define VALUE 2\n')
  const changed = await buildAndRead('changed')
  expect(changed.value).toBe('42')
  expect(changed.identity).not.toBe(initial.identity)
  expect(process.env.CGO_CPPFLAGS).toBe('-DMIDDLEWARE_BASE=40')
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(module)
  expect(await readFile(join(root, 'go.work'), 'utf8')).toBe(workspace)
  await expect(readFile(join(root, 'go.work.sum'))).rejects.toMatchObject({ code: 'ENOENT' })
}, 240000)

it.skipIf(process.env.POLYROUTE_CGO_TEST !== '1')('rejects a symlink escaping an imported native package before staging', async ({ onTestFinished }) => {
  vi.stubEnv('CGO_ENABLED', '1');onTestFinished(() => vi.unstubAllEnvs())
  const root = await mkdtemp(join(tmpdir(), 'polyroute-cgo-symlink-'))
  const outside = await mkdtemp(join(tmpdir(), 'polyroute-cgo-outside-'))
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
    await rm(outside, { recursive: true, force: true, maxRetries: 5 })
  })
  await mkdir(join(root, 'policy'))
  await writeFile(join(root, 'go.mod'), 'module example.com/cgosymlink\n\ngo 1.26.0\n')
  await writeFile(join(root, 'policy/policy.go'), 'package policy\nimport "C"\nimport "net/http"\nfunc Apply(next http.Handler) http.Handler {return next}\n')
  await writeFile(join(outside, 'value.inc'), '#define VALUE 41\n')
  await symlink(outside, join(root, 'policy/native'), process.platform === 'win32' ? 'junction' : 'dir')
  const gateway = { middleware: [{ package: 'example.com/cgosymlink/policy', function: 'Apply' }] }
  await expect(identifyGateway(root, [], { gateway })).rejects.toThrow(/symlink/i)
  await expect(readdir(join(root, 'polyroute_generated'))).rejects.toMatchObject({ code: 'ENOENT' })
}, 30000)
