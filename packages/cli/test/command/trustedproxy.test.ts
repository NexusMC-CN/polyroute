import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication } from '../../dist/runtime/application.js'

it('accepts normalized client identity only from a trusted immediate proxy across Go and Fastify', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-trusted-proxy-'))
  let runtime: Awaited<ReturnType<typeof runApplication>> | undefined
  try {
    await mkdir(join(root, 'src/routes/go'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"trusted-proxy","type":"module"}')
    const goMod = 'module example.com/trustedproxy\n\ngo 1.26.0\n'
    await writeFile(join(root, 'go.mod'), goMod)
    await writeFile(join(root, 'src/routes/go/route.go'), 'package route\nimport("encoding/json";"net/http")\nfunc GET(w http.ResponseWriter,r *http.Request){json.NewEncoder(w).Encode(map[string]any{"remote":r.RemoteAddr,"proto":r.Header.Get("X-Forwarded-Proto"),"xff":r.Header.Get("X-Forwarded-For"),"forwarded":r.Header.Get("Forwarded"),"tls":r.TLS!=nil})}\n')
    await writeFile(join(root, 'app.mjs'), 'export default async app=>{app.get("/node",async r=>({ip:r.ip,proto:r.protocol,xff:r.headers["x-forwarded-for"],forwarded:r.headers.forwarded??""}))}\n')
    const config = (trustedProxies: string[]) => writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ ingress: { trustedProxies }, plugins: [{ name: 'app', module: './app.mjs' }] }))
    await config([])
    const built = await buildCommand(root)
    for (const trusted of [false, true]) {
      await config(trusted ? ['127.0.0.1/32'] : [])
      const diagnostics: string[] = []
      runtime = await runApplication(root, { port: 0 }, !trusted, () => {}, message => diagnostics.push(message))
      const initial = runtime.status()
      expect(initial.generationId).toBe(built.generationId)
      const base = 'http://' + runtime.status().publicAddress
      const supplied = { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https', forwarded: 'for=1.1.1.1;proto=ftp', 'x-polyroute-ingress-remote': '1.1.1.1:0', 'x-polyroute-ingress-proto': 'ftp' }
      const go = await (await fetch(base + '/go', { headers: supplied })).json() as Record<string, unknown>
      const node = await (await fetch(base + '/node', { headers: supplied })).json() as Record<string, unknown>
      expect(go).toMatchObject({ xff: trusted ? '198.51.100.7' : '127.0.0.1', proto: trusted ? 'https' : 'http', forwarded: '', tls: false })
      expect(go.remote).toMatch(trusted ? /^198.51.100.7:0$/ : /^127.0.0.1:[0-9]+$/)
      expect(node).toMatchObject({ ip: trusted ? '198.51.100.7' : '127.0.0.1', proto: trusted ? 'https' : 'http', forwarded: '' })
      const invalid = [ {}, { 'x-forwarded-for': '198.51.100.7' },
        { 'x-forwarded-for': '1.1.1.1, 2.2.2.2', 'x-forwarded-proto': 'https' },
        { 'x-forwarded-for': 'localhost', 'x-forwarded-proto': 'https' },
        { 'x-forwarded-for': '1.1.1.1:80', 'x-forwarded-proto': 'https' },
        { 'x-forwarded-for': '1.1.1.1', 'x-forwarded-proto': 'HTTPS' },
        { 'x-forwarded-for': '1.1.1.1', 'x-forwarded-proto': 'ftp' },
      ]
      for (const headers of invalid) {
        const response = await fetch(base + '/go', { headers: headers as Record<string,string> })
        expect(response.status).toBe(trusted ? 400 : 200); await response.text()
      }
      const duplicate = await new Promise<number>((resolve, reject) => {
        const req = request(base + '/go', { headers: { 'x-forwarded-for': ['1.1.1.1', '2.2.2.2'], 'x-forwarded-proto': ['https', 'http'] } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode!)) })
        req.once('error', reject); req.end()
      })
      expect(duplicate).toBe(trusted ? 400 : 200)
      if (trusted) {
        const response = await fetch(base + '/node', { headers: { 'x-forwarded-for': '2001:db8::7', 'x-forwarded-proto': 'http' } })
        expect(await response.json()).toMatchObject({ ip: '2001:db8::7', proto: 'http' })
      } else {
        await config(['127.0.0.1/32'])
        await vi.waitFor(() => expect(diagnostics.filter(message => message.includes('trustedProxies'))).toHaveLength(1), { timeout: 5000 })
        expect(runtime.status()).toEqual(initial)
        process.kill(initial.ingressPid!)
        await vi.waitFor(() => expect(runtime!.status().ingressPid).not.toBe(initial.ingressPid), { timeout: 10000 })
        const recovered = runtime.status()
        expect(recovered.nodePid).toBe(initial.nodePid)
        expect(recovered.gatewayPid).toBe(initial.gatewayPid)
        expect(recovered.generationId).toBe(initial.generationId)
        const afterRecovery = await (await fetch(base + '/node', { headers: supplied })).json()
        expect(afterRecovery).toMatchObject({ ip: '127.0.0.1', proto: 'http' })
        expect(diagnostics.filter(message => message.includes('trustedProxies'))).toHaveLength(1)
      }
      await runtime.close(); runtime = undefined
    }
    expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(goMod)
  } finally { await runtime?.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
}, 120000)
