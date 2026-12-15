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

it.each(['Users.res', 'users.res', 'route.res', 'route_lower.res'])('builds freely named %s with shared modules, relative resources and incremental updates', async filename => {
  await setup()
  const userSource = 'src/routes/users/' + filename
  const postSource = 'src/routes/posts/Posts.res'
  await rename(join(projectRoot, users), join(projectRoot, userSource))
  await rename(join(projectRoot, posts), join(projectRoot, postSource))
  const options = { projectRoot, sourceFiles: [userSource, postSource] }
  const configPath = join(projectRoot, 'rescript.json')
  const configContents = await readFile(configPath, 'utf8')
  const result = await adapter.buildReScript(options)
  expect(result.entries.get(userSource)).toBe('src/routes/users/' + filename.slice(0, -4) + '.route.mjs')
  expect(result.entries.get(postSource)).toBe('src/routes/posts/Posts.route.mjs')
  const script = 'const modules = await Promise.all(process.argv.slice(1).map(path => import(path))); console.log(JSON.stringify(modules.map(module => module.get())))'
  expect(JSON.parse(load(result.entries, script))).toEqual(['shared:users-local', 'shared:posts-resource:posts-template'])
  const source = await readFile(join(projectRoot, userSource), 'utf8')
  await writeFile(join(projectRoot, userSource), source.replace('Shared.decorate(getLabel())', 'Shared.decorate(getLabel()) ++ ":edited"'))
  const updated = await adapter.buildReScript(options)
  expect(JSON.parse(load(updated.entries, script))).toEqual(['shared:users-local:edited', 'shared:posts-resource:posts-template'])
  expect(await readFile(configPath, 'utf8')).toBe(configContents)
  await writeFile(join(projectRoot, userSource), 'let get = () => Shared.decorate(123)\n')
  const error = await adapter.buildReScript(options).catch(String)
  expect(String(error)).toContain(filename + ':1:')
  expect(String(error)).toContain('expecting: string')
}, 30_000)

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

it('allows a helper whose name matches only the old route suffix', async () => {
  const options = await setup()
  await writeFile(join(projectRoot, 'src/UsersRoute.res'), 'let label = "other"')
  const result = await adapter.buildReScript(options)
  expect(result.files).toContain('src/UsersRoute.route.mjs')
  expect(load(result.entries, 'console.log((await import(process.argv[1])).get())')).toBe('shared:users-local')
}, 30_000)

it('rejects an actual duplicate module with both original sources', async () => {
  const options = await setup()
  await writeFile(join(projectRoot, 'src/Route_UsersRoute.res'), 'let label = "other"')
  const error = await adapter.buildReScript(options).catch(String)
  expect(String(error)).toContain('Duplicate module name')
  expect(String(error)).toContain('route_UsersRoute.res')
  expect(String(error)).toContain('Route_UsersRoute.res')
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
    '@val @scope("JSON") external parseJson: string => JSON.t = "parse"',
    'let get = (client: PolyRouteGo.t) => {',
    ' let controller = PolyRouteGo.abortController()',
    ' controller->PolyRouteGo.abort',
    ' client->PolyRouteGo.callJsonWithOptions("pricing.quote", parseJson("null"), {signal: controller->PolyRouteGo.signal})',
    '}',
  ].join('\n'))
  const result = await adapter.buildReScript({ ...options, sourceFiles: [users] })
  const nodeEntry = pathToFileURL(fileURLToPath(new URL('../../../node/dist/index.js', import.meta.url))).href
  const sharedEntry = pathToFileURL(fileURLToPath(new URL('../../../shared/dist/index.js', import.meta.url))).href
  const output = load(result.entries, [
    'const {createGoBridgeClient}=await import(' + JSON.stringify(nodeEntry) + ')',
    'const {createServer}=await import("node:net"); const {once}=await import("node:events"); const {randomUUID}=await import("node:crypto"); const {tmpdir}=await import("node:os"); const {join}=await import("node:path")',
    'const {IPC_LIMITS,createIpcFrameDecoder,encodeIpcFrame}=await import(' + JSON.stringify(sharedEntry) + ')',
    'const path=process.platform==="win32" ? String.fromCharCode(92,92,46,92,112,105,112,101,92)+"rescript-"+randomUUID() : join(tmpdir(),"rescript-"+randomUUID()+".sock")',
    'let sent=0; const server=createServer(socket=>{socket.on("error",()=>{}); const decoder=createIpcFrameDecoder(); socket.on("data",data=>{for(const frame of decoder.push(data)){if(frame.kind===1)socket.write(encodeIpcFrame({kind:2,mode:0,requestId:0n,metadata:{gatewayArtifactId:"gateway-a",clientNonce:frame.metadata.clientNonce,sessionId:"a".repeat(32)},payload:new Uint8Array()})); else sent++}})})',
    'server.listen(path); await once(server,"listening"); const client=await createGoBridgeClient({protocolVersion:2,path,token:"private-token",gatewayArtifactId:"gateway-a",...IPC_LIMITS})',
    'try { await (await import(process.argv[1])).get(client); throw new Error("Expected cancellation") } catch(error) { console.log(JSON.stringify({kind:error.kind,name:error.name,message:error.message,sent})) } finally { await client.close(); await new Promise(resolve=>server.close(resolve)) }',
  ].join('\n'))
  expect(JSON.parse(output)).toMatchObject({ kind: 'cancelled', sent: 0 })
}, 30000)

it('compiles typed symmetric callbacks and native byte streams',async()=>{
 const options=await setup()
 for(const name of ['PolyRoute.res','PolyRouteGo.res'])await cp(fileURLToPath(new URL('../../bindings/'+name,import.meta.url)),join(projectRoot,'src',name))
 await writeFile(join(projectRoot,users),[
  'let get = (client: PolyRouteGo.t) => {',
  ' client->PolyRouteGo.registerJson("node.json", async (input, _) => input)',
  ' client->PolyRouteGo.registerBytes("node.bytes", async (input, _) => input)',
  ' client->PolyRouteGo.registerStream("node.stream", async (stream, _) => {await PolyRouteGo.writeStream(stream, PolyRouteGo.bytes([1]));await PolyRouteGo.endStream(stream)})',
  ' let stream = client->PolyRouteGo.stream("go.stream")',
  ' let _reader = stream->PolyRouteGo.reader',
  ' stream->PolyRouteGo.cancelStream',
  '}',
  'let cancel = async (stream: PolyRouteGo.stream) => {let done = PolyRouteGo.completeStream(stream);PolyRouteGo.cancelStream(stream);await done}',
 ].join('\n'))
 const compiled=await adapter.buildReScript({...options,sourceFiles:[users]})
 expect(compiled.entries.has(users)).toBe(true)
 const output=load(compiled.entries,'const {PassThrough}=await import("node:stream");try {await (await import(process.argv[1])).cancel(new PassThrough());console.log("success")}catch(error){console.log(error.code)}')
 expect(output).toBe('ERR_STREAM_PREMATURE_CLOSE')
},30000)

it('rejects a non-ReScript build entry before invoking the compiler', async () => {
  const options = await setup()
  await expect(adapter.buildReScript({ ...options, sourceFiles: ['src/routes/users/Users.ts'] })).rejects.toThrow(
    /\.res source file/,
  )
})
