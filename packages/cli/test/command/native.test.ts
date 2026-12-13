import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { request } from 'node:http'
import { expect, it } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import { rollbackCommand } from '../../dist/command/rollback.js'

it('freezes and serves native Fastify patterns, Host/version conditions and origin through the public Gateway', async () => {
  const root = await mkdtemp(join(fileURLToPath(new URL('../../../../', import.meta.url)), '.polyroute-native-'))
  let runtime: StartedRuntime | undefined
  try {
    await mkdir(join(root, 'src/routes/go-only'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"native-app","type":"module"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/native\n\ngo 1.26.0\n')
    const require = createRequire(import.meta.url)
    await mkdir(join(root, 'node_modules/@fastify'), { recursive: true })
    await symlink(dirname(require.resolve('@fastify/cors/package.json')), join(root, 'node_modules/@fastify/cors'), 'junction')
    await symlink(dirname(require.resolve('acorn/package.json')), join(root, 'node_modules/acorn'), 'junction')
    await writeFile(join(root, 'src/routes/go-only/route.go'), 'package only\nimport "net/http"\nfunc GET(w http.ResponseWriter,r *http.Request){w.Write([]byte("go"))}\n')
    const plugin = [
      'import cors from "@fastify/cors"',
      'import {parse} from "acorn"',
      'export default async function(app){',
      'await app.register(cors,{origin:async origin=>origin==="https://client.example"})',
      'app.get("/library",async()=>({kind:parse("const value=42",{ecmaVersion:"latest"}).body[0].type}))',
      'app.get("/optional/:id?",async req=>({id:req.params.id??null}))',
      'app.get("/numeric/:id(\\\\d+)",async req=>req.params)',
      'app.get("/file/:name.:ext",async req=>req.params)',
      'app.get("/versioned",{constraints:{version:"1.0.0"}},async()=>"v1")',
      'app.get("/versioned",{constraints:{version:"2.0.0"}},async()=>"v2")',
      'app.get("/host",{constraints:{host:"api.example.test:12345"}},async()=>"host")',
      'app.get("/regex-host",{constraints:{host:/^api[.]example[.]test:12345$/i}},async()=>"regex")',
      'app.route({method:"TRACE",url:"/trace",handler:async()=>"trace"})',
      'app.route({method:"QUERY",url:"/query",handler:async()=>"query"})',
      'app.addHttpMethod("PROPFIND",{hasBody:false})',
      'app.route({method:"PROPFIND",url:"/properties",handler:async()=>"properties"})',
      'app.get("/origin",async req=>({host:req.host,ip:req.ip,protocol:req.protocol}))',
      '}',
    ].join('\n')
    await writeFile(join(root, 'plugin.mjs'), plugin)
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ plugins: [{ name: 'native', module: './plugin.mjs' }] }))
    const initial = await buildCommand(root)
    runtime = await runApplication(root, { port: 0 }, false, () => {})
    const base = 'http://' + runtime.status().publicAddress
    expect(await (await fetch(base + '/optional')).json()).toEqual({ id: null })
    expect(await (await fetch(base + '/numeric/42')).json()).toEqual({ id: '42' })
    expect(await (await fetch(base + '/file/readme.md')).json()).toEqual({ name: 'readme', ext: 'md' })
    const library = await fetch(base + '/library', { headers: { origin: 'https://client.example' } })
    expect(await library.json()).toEqual({ kind: 'VariableDeclaration' })
    expect(library.headers.get('access-control-allow-origin')).toBe('https://client.example')
    for (const version of ['1.0.0', '2.0.0']) expect(await (await fetch(base + '/versioned', { headers: { 'accept-version': version } })).text()).toBe('v' + version[0])
    for (const [path, body] of [['/host', 'host'], ['/regex-host', 'regex'], ['/origin', 'origin'], ['/trace', 'trace'], ['/query', 'query'], ['/properties', 'properties']]) {
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const outgoing = request(base + path, { method: path === '/trace' ? 'TRACE' : path === '/query' ? 'QUERY' : path === '/properties' ? 'PROPFIND' : 'GET', localAddress: '127.0.0.2', headers: {
          host: 'api.example.test:12345', 'x-forwarded-for': '198.51.100.1', 'x-forwarded-proto': 'https',
          ...(path === '/query' ? { 'content-type': 'application/json' } : {}),
        } }, response => { let body = ''; response.on('data', chunk => { body += chunk }); response.on('end', () => resolve({ status: response.statusCode!, body })) })
        outgoing.on('error', reject); outgoing.end(path === '/query' ? '{}' : undefined)
      })
      expect(response.status, path + ': ' + response.body).toBe(200)
      if (body === 'origin') expect(JSON.parse(response.body)).toEqual({ host: 'api.example.test:12345', ip: '127.0.0.2', protocol: 'http' })
      else expect(response.body).toBe(body)
    }
    expect(await (await fetch(base + '/go-only')).text()).toBe('go')
    await runtime.close(); runtime = undefined
    await writeFile(join(root, 'plugin.mjs'), plugin.replace('async()=>"v1"', 'async()=>"changed-v1"'))
    const changed = await buildCommand(root)
    expect(changed.generationId).not.toBe(initial.generationId)
    await rollbackCommand(root, initial.generationId)
    runtime = await runApplication(root, { port: 0 }, false, () => {})
    expect(await (await fetch('http://' + runtime.status().publicAddress + '/versioned', { headers: { 'accept-version': '1.0.0' } })).text()).toBe('v1')
  } finally {
    await runtime?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120000)
