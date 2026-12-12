import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import * as go from '../../src/index.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execute = promisify(execFile)
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture(body: string) {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-register-')); roots.push(root)
  await mkdir(join(root, 'internal/api'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/app\n\ngo 1.26.0\n')
  await writeFile(join(root, 'internal/api/routes.go'), 'package api\nimport ("net/http"; "os")\ntype Registrar interface { Handle(string,string,http.Handler) }\nfunc RegisterRoutes(r Registrar) { _ = os.Getenv("PATH"); ' + body + ' }\n')
  return root
}
const registrations = [{ package: 'example.com/app/internal/api', function: 'RegisterRoutes' }]
it('collects native Go registrations with stable identities and tracks implementation changes', async () => {
  const root = await fixture('r.Handle("GET","/users/:id",http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){ w.Write([]byte(r.PathValue("id"))) }))')
  const before = await readFile(join(root, 'go.mod'))
  const first = await go.discoverGoRoutes(root, registrations, { namespace: 'test' })
  expect(first.routes).toMatchObject([{ method: 'GET', path: '/users/:id', source: 'example.com/app/internal/api#RegisterRoutes', language: 'go', runtime: 'go' }])
  const again = await go.discoverGoRoutes(root, registrations, { namespace: 'test' })
  expect(again).toEqual(first)
  const source = join(root, 'internal/api/routes.go')
  await writeFile(source, (await readFile(source, 'utf8')).replace('w.Write([]byte(r.PathValue("id")))', 'w.Write([]byte("changed"))'))
  const changed = await go.discoverGoRoutes(root, registrations, { namespace: 'test' })
  expect(changed.routes).toEqual(first.routes)
  expect(changed.digest).not.toBe(first.digest)
  expect(await readFile(join(root, 'go.mod'))).toEqual(before)
}, 60000)
it.each([['nil', 'r.Handle("GET","/nil",nil)'], ['duplicate', 'r.Handle("GET","/x",http.NotFoundHandler());r.Handle("GET","/x",http.NotFoundHandler())'], ['method', 'r.Handle("BOGUS","/x",http.NotFoundHandler())'], ['path', 'r.Handle("GET","/x/*",http.NotFoundHandler())']])('rejects %s registrations before publication', async (_kind, body) => {
  await expect(go.discoverGoRoutes(await fixture(body), registrations, { namespace: 'test' })).rejects.toThrow(/route|handler|method|wildcard|registration/i)
}, 60000)

it('rejects changed environment registration catalogs before readiness', async () => {
  const root = await fixture('path := "/first"; if os.Getenv("POLYROUTE_TEST_DRIFT") == "yes" { path = "/second" }; r.Handle("GET",path,http.NotFoundHandler())')
  const catalog = await go.discoverGoRoutes(root, registrations)
  const built = await go.buildGateway({ projectRoot: root, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway'), routes: [], registrations, registeredRoutes: catalog.routes })
  const manifest = { manifestVersion: 1, generationId: 'test-generation', nodeArtifactId: 'no-node', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: catalog.routes }
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest))
  const args = ['--manifest', join(root, 'manifest.json'), '--build-root', root, '--check']
  await expect(execute(built.executablePath, args, { cwd: root, timeout: 10000, env: { ...process.env, POLYROUTE_TEST_DRIFT: 'no' } })).resolves.toMatchObject({ stderr: '' })
  await expect(execute(built.executablePath, args, { cwd: root, timeout: 10000, env: { ...process.env, POLYROUTE_TEST_DRIFT: 'yes' } })).rejects.toThrow(/catalog changed/i)
}, 60000)

it('rejects a registration function whose returned error would otherwise be silently ignored', async () => {
  const root = await fixture('r.Handle("GET","/x",http.NotFoundHandler())')
  const path = join(root, 'internal/api/routes.go')
  await writeFile(path, (await readFile(path, 'utf8')).replace('func RegisterRoutes(r Registrar)', 'func RegisterRoutes(r Registrar) error').replace('http.NotFoundHandler()) }', 'http.NotFoundHandler()); return os.ErrPermission }'))
  await expect(go.discoverGoRoutes(root, registrations)).rejects.toThrow(/signature|return|RegisterRoutes/i)
}, 60000)

it('keeps private bridge changes out of the registered public route identity', async () => {
  const root = await fixture('r.Handle("GET","/public",http.NotFoundHandler())')
  await writeFile(join(root, 'go.mod'), (await readFile(new URL('../poc/bridge/production/go.mod', import.meta.url), 'utf8')).replace('example.com/ipcproduction', 'example.com/app'))
  await writeFile(join(root, 'go.sum'), await readFile(new URL('../poc/bridge/production/go.sum', import.meta.url)))
  await mkdir(join(root, 'internal/bridge'), { recursive: true })
  const bridge = join(root, 'internal/bridge/bridge.go')
  const source = (code: number) => 'package bridge\nimport "context"\nfunc Quote(ctx context.Context,input []byte) ([]byte,error) { return []byte{' + code + '},nil }\n'
  await writeFile(bridge, source(200))
  const catalog = await go.discoverGoRoutes(root, registrations)
  const options = { registrations, registeredRoutes: catalog.routes, gateway: { bridge: { operations: [{ package: 'example.com/app/internal/bridge', function: 'Quote', mode: 'bytes' as const, operation: 'pricing.quote' }] } } }
  const first = await go.identifyGateway(root, [], options)
  await writeFile(bridge, source(201))
  const second = await go.identifyGateway(root, [], options)
  expect(second.gatewayArtifactId).not.toBe(first.gatewayArtifactId)
  expect(second.goRegistryId).toBe(first.goRegistryId)
}, 60000)

it('keeps registration cache identity portable when an application directory moves', async () => {
  const root = await fixture('r.Handle("GET","/public",http.NotFoundHandler())')
  const moved = await mkdtemp(join(tmpdir(), 'polyroute-register-moved-')); roots.push(moved)
  await cp(root, moved, { recursive: true })
  const first = await go.inspectGoRegistrations(root, registrations)
  const second = await go.inspectGoRegistrations(moved, registrations)
  expect(second.digest).toBe(first.digest)
}, 30000)
