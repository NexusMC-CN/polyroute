import { request } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'

// Exact versions are pinned in this package's devDependencies. These tests use
// real Node modules and the public Go Gateway listener, without external services.
const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const require = createRequire(import.meta.url)
let root: string
let runtime: StartedRuntime | undefined
let base: string
const diagnostics: string[] = []

beforeAll(async () => {
  root = await mkdtemp(join(repository, '.polyroute-compatibility-'))
  await mkdir(join(root, 'src/routes/go-health'), { recursive: true })
  await mkdir(join(root, 'public'), { recursive: true })
  await mkdir(join(root, 'autoload/_id'), { recursive: true })
  // Link only the installed test dependency scope; production artifacts still
  // load third-party packages with normal application package resolution.
  await mkdir(join(root, 'node_modules/@fastify'), { recursive: true })
  for (const name of ['cookie', 'jwt', 'cors', 'helmet', 'formbody', 'multipart', 'swagger', 'swagger-ui', 'autoload', 'static']) {
    await symlink(dirname(require.resolve('@fastify/' + name + '/package.json')), join(root, 'node_modules/@fastify', name), 'junction')
  }
  await writeFile(join(root, 'package.json'), '{"name":"compatibility-app","private":true,"type":"module"}')
  await writeFile(join(root, 'go.mod'), 'module example.com/compatibility\n\ngo 1.26.0\n')
  await writeFile(join(root, 'src/routes/go-health/route.go'), 'package health\nimport "net/http"\nfunc GET(w http.ResponseWriter,r *http.Request) { w.Write([]byte("go-healthy")) }\n')
  await writeFile(join(root, 'public/message.txt'), 'static-resource')
  await writeFile(join(root, 'autoload/_id/index.cjs'), 'module.exports = async function(app) { app.get("/", async request => ({id:request.params.id,loaded:"cjs"})) }\n')
  await writeFile(join(root, 'plugin.mjs'), [
    'import cookie from "@fastify/cookie"',
    'import jwt from "@fastify/jwt"',
    'import cors from "@fastify/cors"',
    'import helmet from "@fastify/helmet"',
    'import formbody from "@fastify/formbody"',
    'import multipart from "@fastify/multipart"',
    'import swagger from "@fastify/swagger"',
    'import swaggerUi from "@fastify/swagger-ui"',
    'import autoload from "@fastify/autoload"',
    'import staticFiles from "@fastify/static"',
    'import {createHash} from "node:crypto"',
    'import {createServer,connect} from "node:net"',
    'import {once} from "node:events"',
    'import {appendFile} from "node:fs/promises"',
    'import {join} from "node:path"',
    'export default async function(app,options) {',
    ' const connection = createServer(socket=>socket.on("data",data=>socket.write(data)))',
    ' connection.listen(0,"127.0.0.1"); await once(connection,"listening")',
    ' const client = connect(connection.address().port,"127.0.0.1"); await once(client,"connect")',
    ' app.addHook("onClose",async()=>{client.destroy(); await new Promise(resolve=>connection.close(resolve)); await appendFile(join(process.cwd(),"closed.log"),"closed\\n")})',
    ' app.addHook("onRequestAbort",async(_request)=>appendFile(join(process.cwd(),"aborted.log"),"aborted\\n"))',
    ' await app.register(swagger,{openapi:{info:{title:"Compatibility",version:"1.0.0"}}})',
    ' await app.register(cors,{origin:"https://client.example",credentials:true})',
    ' await app.register(helmet)',
    ' await app.register(formbody)',
    ' await app.register(multipart,{limits:{fileSize:32,fieldSize:32,fields:4,files:1,parts:5}})',
    ' app.get("/resource",async()=>{client.write("ping"); const [data]=await once(client,"data"); return {echo:data.toString()}})',
    ' app.get("/scope",async()=>({jwt:app.hasDecorator("jwt")}))',
    ' app.get("/documented",{schema:{querystring:{type:"object",properties:{name:{type:"string"}},required:["name"]},response:{200:{type:"object",properties:{name:{type:"string"}}}}}},async request=>({name:request.query.name}))',
    ' app.post("/form",async request=>request.body)',
    ' app.post("/upload",async request=>{const data=await request.file(); if(request.headers["x-test-upload-cancel"]==="1") await appendFile(join(process.cwd(),"received.log"),"received\\n"); const bytes=await data.toBuffer(); return {filename:data.filename,fieldname:data.fieldname,text:bytes.toString()}})',
    ' app.addContentTypeParser("application/signed",{parseAs:"buffer"},async(_request,body)=>body)',
    ' app.post("/signed",async request=>({hash:createHash("sha256").update(request.body).digest("hex")}))',
    ' await app.register(async scope=>{',
    '  await scope.register(cookie)',
    '  await scope.register(jwt,{secret:"private-compatibility-fixture-secret",cookie:{cookieName:"token",signed:false}})',
    '  scope.get("/login",async (_request,reply)=>{const token=scope.jwt.sign({sub:"alice"}); reply.setCookie("token",token,{path:"/"}); reply.setCookie("preference","dark",{path:"/"}); return {token}})',
    '  scope.get("/expired",async()=>({token:scope.jwt.sign({sub:"alice",exp:1})}))',
    '  scope.get("/secure",{onRequest:async request=>request.jwtVerify()},async request=>({sub:request.user.sub,preference:request.cookies.preference ?? null}))',
    ' },{prefix:"/auth"})',
    ' await app.register(autoload,{dir:options.autoDir,routeParams:true,options:{prefix:"/loaded"}})',
    ' await app.register(staticFiles,{root:options.publicDir,prefix:"/assets/"})',
    ' await app.register(swaggerUi,{routePrefix:"/docs"})',
    ' if(options.failReady) app.addHook("onReady",async()=>{throw new Error("compatibility-ready-failure")})',
    '}',
  ].join('\n'))
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({
    plugins: [{ name: 'ecosystem', module: './plugin.mjs', options: { publicDir: 'public', autoDir: 'autoload' },
      includes: { publicDir: 'public', autoDir: 'autoload' } }],
  }))
  await buildCommand(root, { onDiagnostic: message => diagnostics.push(message) })
  runtime = await runApplication(root, { port: 0 }, true, () => {}, message => diagnostics.push(message))
  base = 'http://' + runtime.status().publicAddress
}, 180000)

afterAll(async () => {
  try { await runtime?.close() }
  finally { if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
})

it('retains cookie/JWT scope, authentication failures, expiry and multiple Set-Cookie headers', async () => {
  const login = await fetch(base + '/auth/login')
  expect(login.status).toBe(200)
  expect(login.headers.getSetCookie()).toHaveLength(2)
  const { token } = await login.json() as { token: string }
  const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  expect(await (await fetch(base + '/auth/secure', { headers: { cookie } })).json()).toEqual({ sub: 'alice', preference: 'dark' })
  expect((await fetch(base + '/auth/secure')).status).toBe(401)
  expect((await fetch(base + '/auth/secure', { headers: { authorization: 'Bearer broken' } })).status).toBe(401)
  const expired = await (await fetch(base + '/auth/expired')).json() as { token: string }
  expect((await fetch(base + '/auth/secure', { headers: { authorization: 'Bearer ' + expired.token } })).status).toBe(401)
  expect(await (await fetch(base + '/scope')).json()).toEqual({ jwt: false })
  expect(token.split('.')).toHaveLength(3)
})

it('preserves native CORS preflight and security headers without exposing private protocol headers', async () => {
  const preflight = await fetch(base + '/documented', { method: 'OPTIONS', headers: {
    origin: 'https://client.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization',
  } })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-origin')).toBe('https://client.example')
  expect(preflight.headers.get('access-control-allow-methods')).toContain('GET')
  const response = await fetch(base + '/documented?name=alice', { headers: { origin: 'https://client.example', 'x-polyroute-bridge-token': 'forged' } })
  expect(response.headers.get('access-control-allow-origin')).toBe('https://client.example')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect([...response.headers.keys()].some(name => name.startsWith('x-polyroute-'))).toBe(false)
  expect((await fetch(base + '/documented')).status).toBe(400)
  const go = await fetch(base + '/go-health')
  expect(await go.text()).toBe('go-healthy')
  expect(go.headers.get('x-content-type-options')).toBeNull()
})

it('passes form bodies, multipart file data, raw signatures and native upload errors through the Gateway', async () => {
  const form = await fetch(base + '/form', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=alice&role=reader' })
  expect(await form.json()).toEqual({ name: 'alice', role: 'reader' })
  const multipart = new FormData()
  multipart.set('file', new Blob(['hello-upload'], { type: 'text/plain' }), 'hello.txt')
  const uploaded = await fetch(base + '/upload', { method: 'POST', body: multipart })
  expect(await uploaded.json()).toEqual({ filename: 'hello.txt', fieldname: 'file', text: 'hello-upload' })
  const large = new FormData()
  large.set('file', new Blob(['x'.repeat(33)]), 'large.txt')
  expect((await fetch(base + '/upload', { method: 'POST', body: large })).status).toBe(413)
  expect((await fetch(base + '/upload', { method: 'POST', headers: { 'content-type': 'multipart/form-data' }, body: 'missing boundary' })).status).toBe(500)
  const signed = 'line1\r\nline2\u0000tail'
  const { createHash } = await import('node:crypto')
  const raw = await fetch(base + '/signed', { method: 'POST', headers: { 'content-type': 'application/signed' }, body: signed })
  expect(await raw.json()).toEqual({ hash: createHash('sha256').update(signed).digest('hex') })
})

it('discovers Swagger UI, autoload params and static wildcard resources with no manual route list', async () => {
  const spec = await fetch(base + '/docs/json')
  expect(spec.status).toBe(200)
  const document = await spec.json() as { info: { title: string }; paths: Record<string, unknown> }
  expect(document.info.title).toBe('Compatibility')
  expect(document.paths).toHaveProperty('/documented')
  expect((await fetch(base + '/docs/')).headers.get('content-type')).toContain('text/html')
  const css = await fetch(base + '/docs/static/swagger-ui.css')
  expect(css.status).toBe(200)
  expect(css.headers.get('content-type')).toContain('text/css')
  const loaded = await fetch(base + '/loaded/42')
  expect(await loaded.json()).toEqual({ id: '42', loaded: 'cjs' })
  const resource = await fetch(base + '/assets/message.txt')
  expect(resource.headers.get('content-type')).toContain('text/plain')
  expect(await resource.text()).toBe('static-resource')
  expect((await fetch(base + '/assets/message.txt', { method: 'HEAD' })).status).toBe(200)
  expect((await fetch(base + '/assets/missing.txt')).status).toBe(404)
})

it('preserves upload aborts and closes real local Node connections on normal and failed candidate shutdown', async () => {
  expect(await (await fetch(base + '/resource')).json()).toEqual({ echo: 'ping' })
  const pending = request(base + '/upload', { method: 'POST', headers: {
    'content-type': 'multipart/form-data; boundary=cancel-boundary', 'x-test-upload-cancel': '1',
  } })
  pending.on('error', () => {})
  try {
    pending.write('--cancel-boundary\r\nContent-Disposition: form-data; name="file"; filename="cancel.txt"\r\nContent-Type: text/plain\r\n\r\nabc')
    await vi.waitFor(async () => expect(await readFile(join(root, 'received.log'), 'utf8')).toContain('received'), { timeout: 5000, interval: 50 })
  } finally { pending.destroy() }
  await vi.waitFor(async () => expect(await readFile(join(root, 'aborted.log'), 'utf8')).toContain('aborted'), { timeout: 5000, interval: 50 })
  const before = (await readFile(join(root, 'closed.log'), 'utf8')).split('\n').filter(Boolean).length
  const activeGeneration = runtime!.status().generationId
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({
    plugins: [{ name: 'ecosystem', module: './plugin.mjs', options: { publicDir: 'public', autoDir: 'autoload', failReady: true },
      includes: { publicDir: 'public', autoDir: 'autoload' } }],
  }))
  await vi.waitFor(() => expect(diagnostics.join('\n')).toContain('compatibility-ready-failure'), { timeout: 30000, interval: 100 })
  await vi.waitFor(async () => expect((await readFile(join(root, 'closed.log'), 'utf8')).split('\n').filter(Boolean).length).toBeGreaterThan(before), { timeout: 5000, interval: 50 })
  expect(runtime!.status().generationId).toBe(activeGeneration)
  expect(await (await fetch(base + '/resource')).json()).toEqual({ echo: 'ping' })
  await runtime!.close(); runtime = undefined
  expect((await readFile(join(root, 'closed.log'), 'utf8')).split('\n').filter(Boolean).length).toBeGreaterThan(before + 1)
}, 60000)

it('keeps explicit Node OPTIONS ahead of Gateway synthesis when no CORS wildcard owns the request', async () => {
  const appRoot = await mkdtemp(join(repository, '.polyroute-options-'))
  let appRuntime: StartedRuntime | undefined
  try {
    await mkdir(join(appRoot, 'src/routes/go-only'), { recursive: true })
    await writeFile(join(appRoot, 'package.json'), '{"name":"options-app","type":"module"}')
    await writeFile(join(appRoot, 'go.mod'), 'module example.com/options\n\ngo 1.26.0\n')
    await writeFile(join(appRoot, 'src/routes/go-only/route.go'), 'package options\nimport "net/http"\nfunc GET(w http.ResponseWriter,r *http.Request) { w.Write([]byte("go")) }\n')
    await writeFile(join(appRoot, 'plugin.mjs'), [
      'export default async function(app) {',
      ' app.get("/node-only",async()=>"node")',
      ' app.options("/explicit",async(_request,reply)=>reply.header("x-options-owner","node").code(202).send("explicit"))',
      '}',
    ].join('\n'))
    await writeFile(join(appRoot, 'polyroute.config.json'), JSON.stringify({ plugins: [{ name: 'options', module: './plugin.mjs' }] }))
    await buildCommand(appRoot)
    appRuntime = await runApplication(appRoot, { port: 0 }, false, () => {})
    const appBase = 'http://' + appRuntime.status().publicAddress
    const explicit = await fetch(appBase + '/explicit', { method: 'OPTIONS' })
    expect(explicit.status).toBe(202)
    expect(explicit.headers.get('x-options-owner')).toBe('node')
    expect(await explicit.text()).toBe('explicit')
    for (const path of ['/go-only', '/node-only']) {
      const automatic = await fetch(appBase + path, { method: 'OPTIONS' })
      expect(automatic.status).toBe(204)
      expect(automatic.headers.get('allow')?.split(', ')).toEqual(['GET', 'HEAD', 'OPTIONS'])
    }
    expect((await fetch(appBase + '/missing', { method: 'OPTIONS' })).status).toBe(404)
  } finally {
    try { await appRuntime?.close() }
    finally { await rm(appRoot, { recursive: true, force: true, maxRetries: 3 }) }
  }
}, 120000)
