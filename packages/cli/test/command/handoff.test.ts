import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import { rollbackCommand } from '../../dist/command/rollback.js'

// A listener-restarting implementation loses the held request or new requests.
it('keeps the public listener and in-flight requests across Go replacement and reuses Go for Node-only updates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-handoff-'))
  let runtime: StartedRuntime | undefined
  let polling = false
  let poll: Promise<void> | undefined
  const controller = new AbortController()
  const failures: string[] = []
  const diagnostics: string[] = []
  try {
    await mkdir(join(root, 'data'))
    await mkdir(join(root, 'src/routes/value'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"handoff-app","type":"module"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/handoff\n\ngo 1.26.0\n')
    const go = (value: string) => `package value
import ("fmt";"net/http";"os";"time")
func GET(w http.ResponseWriter,r *http.Request){
 if r.URL.Query().Get("pid")=="yes" {fmt.Fprint(w,os.Getpid());return}
 if r.URL.Query().Get("hold")=="yes" {
  os.WriteFile("data/entered",[]byte("yes"),0600)
  for {if _,err:=os.Stat("data/release");err==nil{break};select{case <-r.Context().Done():return;case <-time.After(5*time.Millisecond):}}
 }
 fmt.Fprint(w,"${value}")
}`
    const app = (value: string) => 'export default async function(app){app.get("/node",async request=>request.query.pid==="yes"?String(process.pid):"' + value + '")}\n'
    await writeFile(join(root, 'src/routes/value/route.go'), go('a'))
    await writeFile(join(root, 'app.mjs'), app('node-a'))
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ nodeSnapshot: { exclude: ['data'] }, plugins: [{ name: 'application', module: './app.mjs' }] }))
    await buildCommand(root)
    runtime = await runApplication(root, { port: 0 }, true, () => {}, message => diagnostics.push(message))
    const initial = runtime.status()
    const base = 'http://' + initial.publicAddress
    const held = fetch(base + '/value?hold=yes', { signal: controller.signal }).then(response => response.text()).then(value => ({ value }), error => ({ error: String(error) }))
    await vi.waitFor(async () => expect(await readFile(join(root, 'data/entered'), 'utf8')).toBe('yes'), { timeout: 5000 })
    let seenNew = false
    polling = true
    poll = (async () => {
      while (polling) {
        try {
          const response = await fetch(base + '/value', { signal: AbortSignal.timeout(2000) })
          const text = await response.text()
          if (response.status !== 200 || !['a', 'b', 'c'].includes(text)) failures.push(response.status + ':' + text)
          if (text === 'b') seenNew = true
        } catch (error) { failures.push(String(error)) }
        await delay(5)
      }
    })()
    await writeFile(join(root, 'src/routes/value/route.go'), go('b'))
    await vi.waitFor(() => expect(seenNew).toBe(true), { timeout: 60000, interval: 10 })
    await writeFile(join(root, 'data/release'), 'yes')
    expect(await held).toEqual({ value: 'a' })
    await vi.waitFor(() => expect(runtime!.status().gatewayPid).not.toBe(initial.gatewayPid), { timeout: 10000 })
    const replaced = runtime.status()
    expect(replaced.publicAddress).toBe(initial.publicAddress)
    const initialIngress = (initial as unknown as { ingressPid: number }).ingressPid
    expect(typeof initialIngress).toBe('number')
    expect((replaced as unknown as { ingressPid: number }).ingressPid).toBe(initialIngress)
    await writeFile(join(root, 'app.mjs'), app('node-b'))
    await vi.waitFor(async () => expect(await (await fetch(base + '/node')).text(), diagnostics.join('\n')).toBe('node-b'), { timeout: 30000 })
    expect(runtime.status().gatewayPid).toBe(replaced.gatewayPid)
    expect((runtime.status() as unknown as { ingressPid: number }).ingressPid).toBe(initialIngress)
    expect(diagnostics.filter(message => /failed|mismatch/i.test(message))).toEqual([])
    await vi.waitFor(() => expect(runtime!.status().nodeArtifactId).not.toBe(replaced.nodeArtifactId), { timeout: 10000 })
    const healthy = runtime.status()
    const healthyGeneration = healthy.generationId
    await rm(join(root, 'data/release'));await rm(join(root, 'data/entered'))
    const realFetch = globalThis.fetch
    let loseAck = true
    let candidateEndpoint = ''
    let candidateGoPid = 0
    let candidateNodePid = 0
    let captive: Promise<string | undefined> | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = typeof init?.body === 'string' && init.body.includes('"endpoint"')
        ? JSON.parse(init.body) as { endpoint: string } : undefined
      if (!loseAck && target && target.endpoint !== candidateEndpoint) {
        throw new Error('injected old target restoration unavailable')
      }
      const response = await realFetch(input, init)
      if (loseAck && response.ok && target) {
        loseAck = false
        candidateEndpoint = target.endpoint
        await response.text()
        candidateGoPid = Number(await (await realFetch(base + '/value?pid=yes')).text())
        candidateNodePid = Number(await (await realFetch(base + '/node?pid=yes')).text())
        captive = realFetch(base + '/value?hold=yes', { signal: AbortSignal.timeout(10000) }).then(value => value.text()).catch(() => undefined)
        await vi.waitFor(async () => expect(await readFile(join(root, 'data/entered'), 'utf8')).toBe('yes'), { timeout: 5000 })
        throw new Error('injected ingress acknowledgment loss')
      }
      return response
    })
    await writeFile(join(root, 'src/routes/value/route.go'), go('c'))
    await vi.waitFor(() => expect(diagnostics.join('\n')).toContain('Go handoff failed with restoration or cleanup errors'), { timeout: 60000, interval: 10 })
    expect(await (await realFetch(base + '/value')).text()).toBe('c')
    expect(() => process.kill(candidateGoPid, 0)).not.toThrow()
    expect(() => process.kill(candidateNodePid, 0)).not.toThrow()
    // Recovery remains blocked across ticks; keep serving the retained candidate.
    await delay(1000)
    expect(await (await realFetch(base + '/value')).text()).toBe('c')
    // The active record can lose its old Gateway while the retained candidate
    // still serves. Rebuild that old target before releasing the candidate.
    process.kill(healthy.gatewayPid)
    await vi.waitFor(() => expect(() => process.kill(healthy.gatewayPid, 0)).toThrow(), { timeout: 5000 })
    await delay(600)
    expect(await (await realFetch(base + '/value')).text()).toBe('c')
    expect(runtime.status().generationId).toBe(healthyGeneration)
    expect(JSON.parse(await readFile(join(root, '.polyroute/current.json'), 'utf8')).generationId).toBe(healthyGeneration)
    await writeFile(join(root, 'src/routes/value/route.go'), go('b'))
    await writeFile(join(root, 'data/release'), 'yes')
    expect(await captive).toBe('c')
    vi.restoreAllMocks()
    await vi.waitFor(async () => expect(await (await fetch(base + '/value')).text()).toBe('b'), { timeout: 10000 })
    await vi.waitFor(() => {
      expect(() => process.kill(candidateGoPid, 0)).toThrow()
      expect(() => process.kill(candidateNodePid, 0)).toThrow()
    }, { timeout: 10000 })
    expect(runtime.status().generationId).toBe(healthyGeneration)
    expect(runtime.status().gatewayPid).not.toBe(healthy.gatewayPid)
    const recoveredGatewayPid = runtime.status().gatewayPid
    expect(JSON.parse(await readFile(join(root, '.polyroute/current.json'), 'utf8')).generationId).toBe(healthyGeneration)
    expect(failures).toEqual([])
    await writeFile(join(root, 'src/routes/value/route.go'), 'package value\nimport "net/http"\nfunc GET(w http.ResponseWriter,r *http.Request){_ = intentionalBuildFailure}\n')
    await vi.waitFor(() => expect(diagnostics.join('\n')).toContain('undefined: intentionalBuildFailure'), { timeout: 30000 })
    expect(await (await fetch(base + '/value')).text()).toBe('b')
    expect(runtime.status().gatewayPid).toBe(recoveredGatewayPid)
    await writeFile(join(root, 'src/routes/value/route.go'), go('b'))
    await rollbackCommand(root, initial.generationId)
    expect(await (await fetch(base + '/value')).text()).toBe('a')
    expect(await (await fetch(base + '/node')).text()).toBe('node-a')
    expect(runtime.status().generationId).toBe(initial.generationId)
    expect((runtime.status() as unknown as { ingressPid: number }).ingressPid).toBe(initialIngress)
    polling = false;await poll
    expect(failures).toEqual([])
  } finally {
    vi.restoreAllMocks()
    polling = false;controller.abort();await poll
    await runtime?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 180000)
