import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import * as adapter from '../../src/index.js'

const require = createRequire(import.meta.url)
const fixture = fileURLToPath(new URL('../../../../fixtures/rescript-mapping/', import.meta.url))
const users = 'src/routes/users/route_UsersRoute.res'
const posts = 'src/routes/posts/route_PostsRoute.res'
let projectRoot: string

async function setup(config: Record<string, unknown> = {}) {
  projectRoot = await mkdtemp(join(tmpdir(), 'polyroute-rescript-build-'))
  await cp(fixture, projectRoot, {
    recursive: true,
    filter: path => !/[/\\](node_modules|lib)([/\\]|$)|\.res\.mjs$/.test(path),
  })
  await mkdir(join(projectRoot, 'node_modules'))
  await symlink(
    dirname(require.resolve('rescript/package.json')), join(projectRoot, 'node_modules/rescript'), 'junction',
  )
  await rename(join(projectRoot, 'src/routes/users/route.res'), join(projectRoot, users))
  await rename(join(projectRoot, 'src/routes/posts/route.res'), join(projectRoot, posts))
  const configPath = join(projectRoot, 'rescript.json')
  const original = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
  await writeFile(configPath, JSON.stringify({ ...original, suffix: '.route.mjs', ...config }))
  expect(adapter).toHaveProperty('buildReScript', expect.any(Function))
  return { projectRoot, sourceFiles: [users, posts] }
}

function load(entries: Map<string, string>, script: string) {
  return execFileSync(process.execPath, [
    '--input-type=module', '-e', script,
    ...[...entries.values()].map(entry => pathToFileURL(join(projectRoot, entry)).href),
  ], { cwd: projectRoot, encoding: 'utf8' }).trim()
}

afterEach(async () => {
  if (projectRoot) await rm(projectRoot, { recursive: true, force: true })
})

it('loads compiler-reported suffixes with shared modules and original relative assets', async () => {
  const options = await setup()
  const configPath = join(projectRoot, 'rescript.json')
  const configContents = await readFile(configPath, 'utf8')
  const result = await adapter.buildReScript(options)
  expect(result.entries.get(users)).toBe('src/routes/users/route_UsersRoute.route.mjs')
  expect(result.entries.get(posts)).toBe('src/routes/posts/route_PostsRoute.route.mjs')
  expect(result.files).toContain('src/Shared.route.mjs')
  expect(result.inputFiles).toEqual(expect.arrayContaining([users, posts, 'src/Shared.res']))
  expect(result.inputFiles).not.toContain('src/Shared.route.mjs')
  expect(result.toolchainVersion).toMatch(/^12\./)
  expect(await readFile(configPath, 'utf8')).toBe(configContents)
  expect(JSON.parse(load(result.entries, 'const modules = await Promise.all(process.argv.slice(1).map(path => import(path))); console.log(JSON.stringify(modules.map(module => module.get())))'))).toEqual([
    'shared:users-local', 'shared:posts-resource:posts-template',
  ])
}, 30_000)

it('compiles a typed get handler and passes the native request and reply through Fastify', async () => {
  const options = await setup()
  await cp(fileURLToPath(new URL('../../bindings/PolyRoute.res', import.meta.url)), join(projectRoot, 'src/PolyRoute.res'))
  const fastify = dirname(require.resolve('fastify/package.json', {
    paths: [fileURLToPath(new URL('../../../typescript/', import.meta.url))],
  }))
  await symlink(fastify, join(projectRoot, 'node_modules/fastify'), 'junction')
  await writeFile(join(projectRoot, users), [
    'type params = {id: string}',
    'type payload = {id: string}',
    'let get = (request: PolyRoute.request<params, unit, unit>, reply: PolyRoute.reply) => {',
    '  let path: params = PolyRoute.params(request)',
    '  PolyRoute.send(reply, {id: path.id})',
    '}',
  ].join('\n'))
  const result = await adapter.buildReScript({ ...options, sourceFiles: [users] })
  const response = load(result.entries, [
    'import Fastify from "fastify"',
    'const app = Fastify()',
    'app.get("/users/:id", (await import(process.argv[1])).get)',
    'const response = await app.inject("/users/42")',
    'console.log(response.body)',
    'await app.close()',
  ].join('\n'))
  expect(JSON.parse(response)).toEqual({ id: '42' })
}, 30_000)

it('preserves original source locations from compiler failure', async () => {
  const options = await setup()
  await writeFile(join(projectRoot, users), 'let get = () => Shared.decorate(123)\n')
  await expect(adapter.buildReScript(options)).rejects.toThrow(/route_UsersRoute\.res:1:.*expecting: string/s)
}, 30_000)

it('rejects a route module name that conflicts with another actually compiled source', async () => {
  const options = await setup()
  await writeFile(join(projectRoot, 'src/UsersRoute.res'), 'let label = "other"')
  await expect(adapter.buildReScript(options)).rejects.toThrow(/route_UsersRoute\.res.*UsersRoute\.res/s)
}, 30_000)

it('ignores unrelated ReScript files excluded from the compiler project', async () => {
  const options = await setup()
  await mkdir(join(projectRoot, 'uncompiled'))
  await writeFile(join(projectRoot, 'uncompiled/UsersRoute.res'), 'invalid ReScript')
  await writeFile(join(projectRoot, 'uncompiled/route.res'), 'invalid ReScript')
  const result = await adapter.buildReScript(options)
  expect(result.entries.get(users)).toBe('src/routes/users/route_UsersRoute.route.mjs')
  expect(result.inputFiles).not.toContain('uncompiled/UsersRoute.res')
}, 30_000)

it('rejects a route omitted from the compiler project even if its expected output exists', async () => {
  const options = await setup({ sources: [{ dir: 'src', subdirs: [{ dir: 'routes/posts' }] }] })
  await writeFile(join(projectRoot, 'src/routes/users/route_UsersRoute.route.mjs'), 'export const get = () => "stale"')
  await expect(adapter.buildReScript(options)).rejects.toThrow(/did not compile.*route_UsersRoute\.res/)
}, 30_000)

it.each([
  [{ namespace: true }, /namespace/],
  [{ 'package-specs': { module: 'commonjs', 'in-source': true } }, /in-source esmodule/],
  [{ 'package-specs': { module: 'esmodule', 'in-source': false } }, /in-source esmodule/],
  [{ 'package-specs': [{ module: 'esmodule', 'in-source': true }, { module: 'commonjs' }] }, /single.*in-source esmodule/],
] as const)('rejects unsupported project configuration %j', async (config, diagnostic) => {
  const options = await setup(config)
  await expect(adapter.buildReScript(options)).rejects.toThrow(diagnostic)
})

it('compiles typed Go bridge cancellation against the shared Node client', async () => {
  const options = await setup()
  const compilerRequire = createRequire(require.resolve('rescript/package.json'))
  await mkdir(join(projectRoot, 'node_modules/@rescript'), { recursive: true })
  await symlink(dirname(compilerRequire.resolve('@rescript/runtime/package.json')), join(projectRoot, 'node_modules/@rescript/runtime'), 'junction')
  for (const name of ['PolyRoute.res', 'PolyRouteGo.res']) {
    await cp(fileURLToPath(new URL('../../bindings/' + name, import.meta.url)), join(projectRoot, 'src', name))
  }
  await writeFile(join(projectRoot, users), [
    'let get = (client: PolyRouteGo.t) => {',
    ' let controller = PolyRouteGo.abortController()',
    ' controller->PolyRouteGo.abort',
    ' client->PolyRouteGo.request({method: "GET", path: "/quote", signal: controller->PolyRouteGo.signal})',
    '}',
  ].join('\n'))
  const result = await adapter.buildReScript({ ...options, sourceFiles: [users] })
  const nodeEntry = pathToFileURL(fileURLToPath(new URL('../../../node/dist/index.js', import.meta.url))).href
  const output = load(result.entries, [
    'const {createGoBridgeClient}=await import(' + JSON.stringify(nodeEntry) + ')',
    'const client=createGoBridgeClient({protocolVersion:1,endpoint:"http://127.0.0.1:1",token:"private-token",gatewayArtifactId:"gateway-a",maxRequestBodyBytes:1024,maxResponseBodyBytes:1024,requestTimeoutMs:1000})',
    'try { await (await import(process.argv[1])).get(client); throw new Error("Expected cancellation") } catch(error) { console.log(JSON.stringify({kind:error.kind,name:error.name,message:error.message})) } finally { await client.close() }',
  ].join('\n'))
  expect(JSON.parse(output)).toMatchObject({ kind: 'cancelled' })
}, 30000)

it('rejects the ambiguous route.res name before building', async () => {
  const options = await setup()
  await expect(adapter.buildReScript({ ...options, sourceFiles: ['src/routes/users/route.res'] })).rejects.toThrow(
    /route_<UniqueModuleName>\.res/,
  )
})
