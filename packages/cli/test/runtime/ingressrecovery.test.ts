import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { createGenerationManager, loadGeneration } from '../../dist/generation/build.js'
import { createSupervisor } from '../../dist/runtime/supervisor.js'

it.each(['ingress restart', 'supervisor close'])('owns retained candidate processes during %s', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-ingress-recovery-'))
  const buildRoot = join(root, '.polyroute/builds')
  const pointerPath = join(root, '.polyroute/current.json')
  const runtime = createSupervisor(root, buildRoot, () => {})
  const realFetch = globalThis.fetch
  let candidateGoPid = 0
  let candidateNodePid = 0
  try {
    await mkdir(join(root, 'src/routes/value'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"ingress-recovery-app","type":"module"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/ingressrecovery\n\ngo 1.26.0\n')
    const source = (value: string) => 'package value\nimport ("fmt";"net/http";"os")\nfunc GET(w http.ResponseWriter,r *http.Request){if r.URL.Query().Get("pid")=="yes"{fmt.Fprint(w,os.Getpid());return};fmt.Fprint(w,"' + value + '")}\n'
    await writeFile(join(root, 'src/routes/value/route.go'), source('old'))
    await writeFile(join(root, 'app.mjs'), 'export default async function(app){app.get("/node",async()=>String(process.pid))}\n')
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ plugins: [{ name: 'application', module: './app.mjs' }] }))
    const first = await buildCommand(root)
    await writeFile(join(root, 'src/routes/value/route.go'), source('candidate'))
    const second = await buildCommand(root, { publish: false })
    const current = await loadGeneration(buildRoot, first.generationId)
    await runtime.activate(current, '127.0.0.1:0')
    const initial = runtime.status(current)
    const base = 'http://' + initial.publicAddress
    let selectedEndpoint = ''
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = typeof init?.body === 'string' && init.body.includes('"endpoint"')
        ? JSON.parse(init.body) as { endpoint: string } : undefined
      if (selectedEndpoint && target && target.endpoint !== selectedEndpoint) throw new Error('injected restoration unavailable')
      const response = await realFetch(input, init)
      if (!selectedEndpoint && target && response.ok) {
        selectedEndpoint = target.endpoint
        await response.text()
        candidateGoPid = Number(await (await realFetch(base + '/value?pid=yes')).text())
        candidateNodePid = Number(await (await realFetch(base + '/node')).text())
        throw new Error('injected ingress acknowledgment loss')
      }
      return response
    })
    const manager = createGenerationManager({ buildRoot, pointerPath })
    await expect(manager.rollback(second.generationId, runtime.supervisor)).rejects.toThrow('Go handoff failed with restoration or cleanup errors')
    expect(await (await realFetch(base + '/value')).text()).toBe('candidate')
    expect(JSON.parse(await readFile(pointerPath, 'utf8')).generationId).toBe(first.generationId)
    expect(() => process.kill(candidateGoPid, 0)).not.toThrow()
    expect(() => process.kill(candidateNodePid, 0)).not.toThrow()
    if (scenario === 'ingress restart') {
      process.kill(initial.ingressPid!)
      await vi.waitFor(() => expect(() => process.kill(initial.ingressPid!, 0)).toThrow(), { timeout: 5000 })
      await vi.waitFor(async () => {
        await expect(runtime.recoverGateway(current)).rejects.toThrow('injected restoration unavailable')
        expect(runtime.status(current).ingressPid).not.toBe(initial.ingressPid)
      }, { timeout: 5000 })
      expect(await (await realFetch(base + '/value')).text()).toBe('old')
      expect(() => process.kill(candidateGoPid, 0)).not.toThrow()
      expect(() => process.kill(candidateNodePid, 0)).not.toThrow()
      vi.restoreAllMocks()
      await vi.waitFor(async () => expect(await runtime.recoverGateway(current)).toBe(true), { timeout: 5000, interval: 50 })
      expect(await (await realFetch(base + '/value')).text()).toBe('old')
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([runtime.close(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Supervisor close exceeded its cleanup budget')), 10000)
        })])
      } finally { clearTimeout(timer) }
      expect(() => process.kill(initial.gatewayPid, 0)).toThrow()
      expect(() => process.kill(initial.nodePid, 0)).toThrow()
      expect(() => process.kill(initial.ingressPid!, 0)).toThrow()
    }
    expect(() => process.kill(candidateGoPid, 0)).toThrow()
    expect(() => process.kill(candidateNodePid, 0)).toThrow()
  } finally {
    vi.restoreAllMocks()
    await runtime.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 120000)
