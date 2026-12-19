import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const repository = fileURLToPath(new URL('../../', import.meta.url))
const pnpmCli = process.env.npm_execpath
assert(pnpmCli, 'Run this check with pnpm verify:install')
const npmCandidates = [
  join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
]
let npmCli
for (const candidate of npmCandidates) {
  try { await access(candidate); npmCli = candidate; break } catch {}
}
assert(npmCli, 'Cannot find npm CLI next to Node.js')
const packageDirectories = ['polyroute', 'core', 'cli', 'node', 'typescript', 'rescript', 'go', 'autoload', 'plugin', 'shared']
const releaseVersion = JSON.parse(await readFile(join(repository, 'packages/polyroute/package.json'), 'utf8')).version
const scratch = await mkdtemp(join(tmpdir(), 'polyroute-installed-'))
const tarballs = join(scratch, 'tarballs')
const project = join(scratch, 'application')
const env = { ...process.env, NODE_PATH: '' }
const options = { windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024, env }
let child
let closed
try {
  await mkdir(tarballs)
  await mkdir(project)
  for (const directory of packageDirectories) {
    await exec(process.execPath, [pnpmCli, 'pack', '--pack-destination', tarballs, '--json'], { ...options, cwd: join(repository, 'packages', directory) })
  }
  const packed = (await readdir(tarballs)).filter(file => file.endsWith('.tgz')).map(file => join(tarballs, file))
  assert.equal(packed.length, 10)
  await exec(process.execPath, [join(repository, 'packages/cli/dist/cli.js'), 'init'], { ...options, cwd: project })
  await exec(process.execPath, [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund', ...packed, '@node-rs/xxhash@1.7.8', 'sql.js@1.17.0'], { ...options, cwd: project })
  console.log('Installed 10 real tarballs and project-local compilers outside the workspace.')
  for (const directory of packageDirectories) {
    const name = directory === 'polyroute' ? 'polyroute' : 'polyroute-' + directory
    const manifest = JSON.parse(await readFile(join(project, 'node_modules/@nexusmc-cn', name, 'package.json'), 'utf8'))
    assert.equal(manifest.version, releaseVersion, name + ': installed release version mismatch')
    for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
      assert(!version.startsWith('workspace:'))
      if (dependency.startsWith('@nexusmc-cn/polyroute')) assert.equal(version, releaseVersion, name + ': internal dependency version mismatch')
    }
  }
  await exec(process.execPath, ['--input-type=module', '-e', 'import { defineConfig, polyroute, createGoBridgeClient, GoBridgeError } from "@nexusmc-cn/polyroute"; if ([defineConfig, polyroute, createGoBridgeClient, GoBridgeError].some(value=>typeof value!=="function")) throw new Error("Missing public API")'], { ...options, cwd: project })
  for (const path of ['internal/pricing', 'src/routes/tsquote', 'src/routes/resquote', 'src/routes/files/[...path]', 'public']) await mkdir(join(project, path), { recursive: true })
  await writeFile(join(project, 'public/message.txt'), 'installed-resource-one')
  await mkdir(join(project, 'runtime'))
  await writeFile(join(project, 'runtime/late.mjs'), 'export const value = "installed-dynamic-module"')
  await writeFile(join(project, 'runtime/message.txt'), 'installed-dynamic-resource')
  for (const name of ['PolyRoute.res', 'PolyRouteGo.res']) {
    await cp(join(project, 'node_modules/@nexusmc-cn/polyroute-rescript/bindings', name), join(project, 'src', name))
  }
  await writeFile(join(project, 'internal/pricing/pricing.go'), [
    'package pricing', 'import ("context"; "net/http"; "encoding/json")',
    'func Quote(_ context.Context,_ []byte) ([]byte,error) { return json.Marshal(map[string]string{"amount":"9223372036854775807","at":"2026-12-12T12:00:00+08:00"}) }',
    'func QuoteHTTP(w http.ResponseWriter,r *http.Request) { body,err:=Quote(r.Context(),nil); if err!=nil {http.Error(w,"failed",500);return}; w.Header().Set("Content-Type","application/json"); _,_=w.Write(body) }',
    'type Registrar interface { Handle(string,string,http.Handler) }',
    'func RegisterRoutes(r Registrar) { r.Handle("GET","/nativequote",http.HandlerFunc(QuoteHTTP)) }',
  ].join('\n'))
  await writeFile(join(project, 'src/routes/tsquote/Quote.ts'), [
    'import type { Handler } from "@nexusmc-cn/polyroute"',
    'export const GET: Handler = async (request) => { if (!request.server.polyrouteGo) throw new Error("Missing Go bridge"); return request.server.polyrouteGo.callJson("pricing.quote",{}) }',
  ].join('\n'))
  await writeFile(join(project, 'src/routes/resquote/Bridge.res'), [
    '@val @scope("JSON") external parseJson: string => JSON.t = "parse"',
    'let get = async (request: PolyRoute.request<unit, unit, unit>, reply: PolyRoute.reply) => {',
    '  switch request->PolyRouteGo.server->PolyRouteGo.client {',
    '  | None => PolyRoute.send(reply, "missing Go bridge")',
    '  | Some(go) =>',
    '    let value = await go->PolyRouteGo.callJson("pricing.quote", parseJson("{}"))',
    '    PolyRoute.send(reply, value)',
    '  }',
    '}',
  ].join('\n'))
  await writeFile(join(project, 'src/routes/files/[...path]/route.go'), [
    'package files', 'import "net/http"',
    'func GET(w http.ResponseWriter,r *http.Request) { _,_=w.Write([]byte(r.PathValue("path"))) }',
  ].join('\n'))
  await writeFile(join(project, 'plugin.mjs'), [
    'import {createRequire} from "node:module"',
    'import {readFile} from "node:fs/promises"',
    'import initSqlJs from "sql.js"',
    'const require=createRequire(import.meta.url)',
    'export default async function(app) {',
    ' const initial = await app.polyrouteGo.callJson("pricing.quote",{})',
    ' app.get("/pluginquote",async()=>initial)',
    ' app.get("/assets/message.txt",async()=>readFile(new URL("./public/message.txt",import.meta.url),"utf8"))',
    ' app.get("/npmbinary",async()=>{const name="late";const module=await import("./runtime/"+name+".mjs");const SQL=await initSqlJs();const db=new SQL.Database();try{return {native:require("@node-rs/xxhash").xxh64("polyroute").toString(),wasm:db.exec("SELECT 42")[0].values[0][0],module:module.value,resource:await readFile(new URL("./runtime/"+"message.txt",import.meta.url),"utf8")}}finally{db.close()}})',
    '}',
  ].join('\n'))
  await writeFile(join(project, 'polyroute.config.ts'), 'export default ' + JSON.stringify({
    routing: { go: [{ package: 'example.com/my-app/internal/pricing', function: 'RegisterRoutes' }] },
    gateway: { bridge: { operations: [{ operation: 'pricing.quote', mode: 'json', package: 'example.com/my-app/internal/pricing', function: 'Quote' }] } },
    plugins: [{ name: 'local', module: './plugin.mjs' }],
  }))
  await exec(process.execPath, [npmCli, 'run', 'build'], { ...options, cwd: project })
  const bin = join(project, 'node_modules/@nexusmc-cn/polyroute/dist/cli.js')
  child = fork(bin, ['dev', '--port', '0'], { cwd: project, execArgv: [], silent: true, windowsHide: true, env })
  closed = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout })
  let timer
  const ready = await new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Installed application startup timed out: ' + stderr)), 20000)
    lines.once('line', line => { try { resolve(JSON.parse(line)) } catch (error) { reject(error) } })
    child.once('error', reject)
    child.once('exit', code => reject(new Error('Installed application exited with ' + code + ': ' + stderr)))
  }).finally(() => { clearTimeout(timer) })
  const updates = []
  lines.on('line', line => { try { updates.push(JSON.parse(line)) } catch {} })
  async function nextUpdate() {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      const next = updates.shift()
      if (next) return next
      if (child.exitCode !== null) throw new Error('Installed dev application exited: ' + stderr)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('Installed generation update timed out: ' + stderr)
  }
  const base = 'http://' + ready.publicAddress
  const npmBinary = await fetch(base + '/npmbinary', { signal: AbortSignal.timeout(15000) })
  assert.equal(npmBinary.status, 200)
  assert.deepEqual(await npmBinary.json(), { native: '15978232189599371369', wasm: 42, module: 'installed-dynamic-module', resource: 'installed-dynamic-resource' })
  for (const [path, expected] of [['/hello', '{"hello":"world"}'], ['/catalog', 'catalog'], ['/go-health', 'ok']]) {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200, path)
    assert.equal(await response.text(), expected, path)
  }
  assert.equal((await fetch(base + '/readyz', { signal: AbortSignal.timeout(5000) })).status, 200)
  console.log('Installed CLI init/build/dev served TypeScript, ReScript and Go through one public port.')
  assert.equal(await (await fetch(base + '/files/a/b/c', { signal: AbortSignal.timeout(5000) })).text(), 'a/b/c')
  console.log('Installed freely named TS/ReScript and named Go catch-all routes passed.')
  for (const path of ['/tsquote', '/resquote', '/pluginquote']) {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200, path)
    assert.deepEqual(await response.json(), { amount: '9223372036854775807', at: '2026-12-12T12:00:00+08:00' }, path)
  }
  const native = await fetch(base + '/nativequote', { signal: AbortSignal.timeout(5000) })
  assert.equal(native.status, 200)
  assert.deepEqual(await native.json(), { amount: '9223372036854775807', at: '2026-12-12T12:00:00+08:00' })
  const listed = await exec(process.execPath, [bin, 'routes', '--json'], { ...options, cwd: project })
  assert(JSON.parse(listed.stdout).some(route => route.path === '/nativequote' && route.definition === 'programmatic' && route.language === 'go'))
  console.log('Installed native Go registration and frozen route inspection passed alongside filesystem routes.')
  assert.notEqual((await fetch(base + '/quote', { signal: AbortSignal.timeout(5000) })).status, 200)
  console.log('Installed TypeScript, ReScript binding and local Fastify plugin called the same private Go bridge.')
  assert.equal(await (await fetch(base + '/assets/message.txt')).text(), 'installed-resource-one')
  await writeFile(join(project, 'public/message.txt'), 'installed-resource-two')
  const updated = await nextUpdate()
  assert.equal(updated.gatewayPid, ready.gatewayPid)
  assert.equal(updated.gatewayArtifactId, ready.gatewayArtifactId)
  assert.notEqual(updated.nodePid, ready.nodePid)
  assert.equal(await (await fetch(base + '/assets/message.txt')).text(), 'installed-resource-two')
  await exec(process.execPath, [bin, 'rollback', ready.generationId], { ...options, cwd: project })
  const rolledBack = await nextUpdate()
  assert.equal(rolledBack.generationId, ready.generationId)
  assert.equal(await (await fetch(base + '/assets/message.txt')).text(), 'installed-resource-one')
  assert.deepEqual(await (await fetch(base + '/pluginquote')).json(), { amount: '9223372036854775807', at: '2026-12-12T12:00:00+08:00' })
  lines.close()
  console.log('Installed native route discovery, Node-only static resource update and rollback passed.')
} finally {
  if (child) {
    const timer = setTimeout(() => child.kill(), 5000)
    if (child.connected) child.disconnect()
    else child.kill()
    try { await closed } finally { clearTimeout(timer) }
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
}
