import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import { rollbackCommand } from '../../dist/command/rollback.js'
import { runCli } from '../../src/command/run.js'
import { buildCommand } from '../../dist/command/build.js'
import type { SupervisorStatus } from '../../src/runtime/supervisor.js'

it('serves programmatic Go and Fastify without file routes and preserves updates, failure and rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-routing-app-'))
  let runtime: StartedRuntime | undefined
  const states: SupervisorStatus[] = [], diagnostics: string[] = []
  try {
    await mkdir(join(root, 'internal/api'), { recursive: true })
    await writeFile(join(root, 'go.mod'), 'module example.com/routing\n\ngo 1.26.0\n')
    await writeFile(join(root, 'package.json'), '{"type":"module","name":"routing-app"}')
    const source = (version: string) => 'package api\nimport "net/http"\ntype Registrar interface { Handle(string,string,http.Handler) }\nfunc RegisterRoutes(r Registrar) { r.Handle("GET","/go/:id",http.HandlerFunc(func(w http.ResponseWriter,r *http.Request) { w.Write([]byte("' + version + ':"+r.PathValue("id"))) })) }\n'
    const goSource = join(root, 'internal/api/routes.go')
    await writeFile(goSource, source('v1'))
    const plugin = (v: string) => 'export default async function(app) { app.get("/node", async()=>"' + v + '") }'
    await writeFile(join(root, 'plugin.mjs'), plugin('n1'))
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ routing: { filesystem: false, go: [{ package: 'example.com/routing/internal/api', function: 'RegisterRoutes' }] }, plugins: [{ name: 'app', module: './plugin.mjs' }] }))
    runtime = await runApplication(root, { port: 0 }, true, state => states.push(state), message => diagnostics.push(message))
    const request = async (path: string) => (await fetch('http://' + runtime!.status().publicAddress + path)).text()
    const first = runtime.status()
    expect(await request('/go/42')).toBe('v1:42')
    expect(await request('/node')).toBe('n1')
    const output: string[] = []
    await runCli(['routes', '--json'], { cwd: root, stdout: line => output.push(line) })
    expect(JSON.parse(output.join(''))).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'GET', path: '/go/:id', language: 'go', definition: 'programmatic', source: 'example.com/routing/internal/api#RegisterRoutes' }),
      expect.objectContaining({ method: 'GET', path: '/node', definition: 'programmatic' }),
    ]))
    await writeFile(join(root, 'plugin.mjs'), plugin('n2'))
    await vi.waitFor(() => expect(states.at(-1)!.nodePid).not.toBe(first.nodePid), { timeout: 30000, interval: 100 })
    const node = runtime.status()
    expect(node.gatewayPid).toBe(first.gatewayPid)
    expect(node.gatewayArtifactId).toBe(first.gatewayArtifactId)
    expect(await request('/node')).toBe('n2')
    await writeFile(goSource, source('v2'))
    await vi.waitFor(() => expect(states.at(-1)!.gatewayArtifactId).not.toBe(node.gatewayArtifactId), { timeout: 30000, interval: 100 })
    const go = runtime.status()
    expect(go.goRegistryId).not.toBe(node.goRegistryId)
    expect(await request('/go/42')).toBe('v2:42')
    await writeFile(goSource, source('v3').replace('"/go/:id"', '"/node"'))
    await vi.waitFor(() => expect(diagnostics.join('\n')).toMatch(/collision/i), { timeout: 30000, interval: 100 })
    expect(runtime.status().generationId).toBe(go.generationId)
    expect(JSON.parse(await readFile(join(root, '.polyroute/current.json'), 'utf8')).generationId).toBe(go.generationId)
    expect(await request('/go/42')).toBe('v2:42')
    await rollbackCommand(root, node.generationId)
    expect(await request('/go/42')).toBe('v1:42')
    expect(await request('/node')).toBe('n2')
  } catch (error) { throw new Error(diagnostics.join('\n') || 'Routing integration failed', { cause: error }) }
  finally { await runtime?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}, 180000)

it('combines filesystem and programmatic routes in both runtimes and rejects a duplicate without replacing current', async () => {
  const repository = fileURLToPath(new URL('../../../../', import.meta.url))
  const root = await mkdtemp(join(repository, '.polyroute-routing-mixed-'))
  let runtime: StartedRuntime | undefined
  try {
    for (const directory of ['src/routes/filego', 'src/routes/filets', 'internal/api']) await mkdir(join(root, directory), { recursive: true })
    await writeFile(join(root, 'go.mod'), 'module example.com/mixed\n\ngo 1.26.0\n')
    await writeFile(join(root, 'package.json'), '{"type":"module","name":"mixed-app"}')
    await writeFile(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { rootDir: 'src', outDir: 'dist', target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', skipLibCheck: true }, include: ['src/**/*.ts'] }))
    await writeFile(join(root, 'src/routes/filets/route.ts'), 'export function GET() { return "file-ts" }')
    await writeFile(join(root, 'src/routes/filego/route.go'), 'package filego\nimport ("net/http";"sync/atomic")\nvar hits atomic.Int64\nfunc GET(w http.ResponseWriter,r *http.Request){ hits.Add(1); w.Write([]byte("file-go")) }\n')
    const source = (path: string) => 'package filego\nimport ("net/http";"strconv")\ntype Registrar interface { Handle(string,string,http.Handler) }\nfunc RegisterRoutes(r Registrar) { r.Handle("GET","' + path + '",http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){ w.Write([]byte("code-go:"+strconv.FormatInt(hits.Load(),10))) })) }\n'
    const registrationFile = join(root, 'src/routes/filego/registration.go')
    await writeFile(registrationFile, source('/codego'))
    await writeFile(join(root, 'plugin.mjs'), 'export default async function(app) { app.get("/codets",async()=>"code-ts") }')
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ routing: { filesystem: { prefix: '/api' }, go: [{ package: 'example.com/mixed/src/routes/filego', function: 'RegisterRoutes' }] }, plugins: [{ name: 'code', module: './plugin.mjs' }] }))
    const built = await buildCommand(root)
    runtime = await runApplication(root, { port: 0 }, true, () => {})
    for (const [path, body] of [['/api/filego', 'file-go'], ['/api/filets', 'file-ts'], ['/codego', 'code-go:1'], ['/codets', 'code-ts']]) {
      expect(await (await fetch('http://' + runtime.status().publicAddress + path, { signal: AbortSignal.timeout(3000) })).text()).toBe(body)
    }
    await runtime.close(); runtime = undefined
    await writeFile(registrationFile, source('/api/filego'))
    await expect(buildCommand(root)).rejects.toThrow(/collision.*RegisterRoutes.*route.go|collision.*route.go.*RegisterRoutes/i)
    expect(JSON.parse(await readFile(join(root, '.polyroute/current.json'), 'utf8')).generationId).toBe(built.generationId)
  } finally { await runtime?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}, 120000)
