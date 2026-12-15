import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import type { SupervisorStatus } from '../../src/runtime/supervisor.js'

it('replaces a killed Node Runtime without changing Go, ingress, generation, or the pointer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-node-recovery-'))
  let runtime: StartedRuntime | undefined
  const realFetch = globalThis.fetch
  try {
    await writeFile(join(root, 'package.json'), '{"type":"module","name":"node-recovery-app"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/noderecovery\n\ngo 1.26.0\n\nrequire (\n github.com/Microsoft/go-winio v0.6.4\n golang.org/x/sys v0.49.0\n)\n')
    await cp(fileURLToPath(new URL('../../../../fixtures/bridge-ipc/go.sum', import.meta.url)), join(root, 'go.sum'))
    await mkdir(join(root, 'src/routes/health'), { recursive: true })
    await mkdir(join(root, 'internal/pricing'), { recursive: true })
    await writeFile(join(root, 'src/routes/health/route.go'), 'package health\nimport ("fmt";"net/http")\nfunc GET(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,"go-ok")}\n')
    await writeFile(join(root, 'plugin.mjs'), `export default async function(app) {
  const bridge = app.polyrouteGo
  app.get('/node', async () => 'node-ok')
  app.get('/nodepid', async () => String(process.pid))
  app.get('/bridge', async () => bridge.callJson('pricing.quote', {}))
  app.get('/bridgepid', async () => bridge.callJson('pricing.pid', {}))
}`)
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({
      gateway: { bridge: { operations: [
        { operation: 'pricing.quote', mode: 'json', package: 'example.com/noderecovery/internal/pricing', function: 'Quote' },
        { operation: 'pricing.pid', mode: 'json', package: 'example.com/noderecovery/internal/pricing', function: 'Pid' },
      ] } },
      plugins: [{ name: 'application', module: './plugin.mjs', routes: [
        { id: 'node', path: '/node', methods: ['GET'] }, { id: 'nodepid', path: '/nodepid', methods: ['GET'] },
        { id: 'bridge', path: '/bridge', methods: ['GET'] }, { id: 'bridgepid', path: '/bridgepid', methods: ['GET'] },
      ] }],
    }))
    await writeFile(join(root, 'internal/pricing/pricing.go'), 'package pricing\nimport ("context";"encoding/json";"os")\nfunc Quote(_ context.Context,_ []byte)([]byte,error){return json.Marshal(map[string]string{"value":"bridge-ok"})}\nfunc Pid(_ context.Context,_ []byte)([]byte,error){return json.Marshal(map[string]int{"pid":os.Getpid()})}\n')

    runtime = await runApplication(root, { port: 0 }, true)
    const initial = runtime.status()
    const base = 'http://' + initial.publicAddress
    const request = async (path: string) => fetch(base + path, { signal: AbortSignal.timeout(3000) })
    expect(await (await request('/health')).text()).toBe('go-ok')
    expect(await (await request('/node')).text()).toBe('node-ok')
    expect(await (await request('/bridge')).json()).toEqual({ value: 'bridge-ok' })
    expect((await (await request('/bridgepid')).json()).pid).toBe(initial.gatewayPid)
    const pointerPath = join(root, '.polyroute/current.json')
    const pointerBefore = await readFile(pointerPath, 'utf8')

    let failedProbe = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      if (!failedProbe && url.includes('/__polyroute/ready') && headers.has('x-polyroute-node-probe')) {
        failedProbe = true
        return new Response('transient readiness failure', { status: 503 })
      }
      return realFetch(input, init)
    })
    await vi.waitFor(() => expect(failedProbe).toBe(true), { timeout: 5000 })
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(runtime.status().nodePid).toBe(initial.nodePid)
    expect(await (await request('/node')).text()).toBe('node-ok')
    vi.restoreAllMocks()

    let lostReloadAcknowledgement = false
    let injectedAcknowledgementLoss = false
    const reloadBodies: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/__polyroute/control/reload') && typeof init?.body === 'string' && init.body.includes('"nodeEndpoint"')) {
        reloadBodies.push(init.body)
        const response = await realFetch(input, init)
        if (!injectedAcknowledgementLoss && response.ok) {
          await response.text()
          injectedAcknowledgementLoss = true
          lostReloadAcknowledgement = true
          throw new Error('injected Node reload acknowledgement loss')
        }
        return response
      }
      return realFetch(input, init)
    })

    process.kill(initial.nodePid, 'SIGTERM')
    await vi.waitFor(() => expect(lostReloadAcknowledgement).toBe(true), { timeout: 15000, interval: 50 })
    const candidateResponse = await request('/nodepid')
    expect(candidateResponse.status).toBe(200)
    const selectedCandidatePid = Number(await candidateResponse.text())
    expect(selectedCandidatePid).not.toBe(initial.nodePid)
    expect(runtime.status().nodePid).toBe(initial.nodePid)
    expect(() => process.kill(selectedCandidatePid, 0)).not.toThrow()
    await expect.poll(async () => {
      const [node, bridge] = await Promise.all([request('/node'), request('/bridge')])
      if (!node.ok || !bridge.ok) return false
      return (await node.text()) === 'node-ok' && JSON.stringify(await bridge.json()) === '{"value":"bridge-ok"}'
    }, { timeout: 15000, interval: 100 }).toBe(true)
    await expect.poll(() => runtime!.status().nodePid, { timeout: 10000, interval: 100 }).toBe(selectedCandidatePid)
    expect(reloadBodies).toHaveLength(2)
    expect(reloadBodies[1]).toBe(reloadBodies[0])

    const recovered: SupervisorStatus = runtime.status()
    expect(recovered.nodePid).not.toBe(initial.nodePid)
    expect(recovered.nodePid).toBe(selectedCandidatePid)
    expect(recovered.gatewayPid).toBe(initial.gatewayPid)
    expect(recovered.ingressPid).toBe(initial.ingressPid)
    expect(recovered.publicAddress).toBe(initial.publicAddress)
    expect(recovered.generationId).toBe(initial.generationId)
    expect(recovered.gatewayArtifactId).toBe(initial.gatewayArtifactId)
    expect(recovered.nodeArtifactId).toBe(initial.nodeArtifactId)
    expect(recovered.goRegistryId).toBe(initial.goRegistryId)
    expect(await (await request('/health')).text()).toBe('go-ok')
    expect(await readFile(pointerPath, 'utf8')).toBe(pointerBefore)

    vi.restoreAllMocks()
    let initialGatewayControl = ''
    let ingressControl = ''
    const gatewayControls = new Set<string>()
    let failGatewayReadiness = true
    let failIngressControl = false
    let gatewayReadinessFailures = 0
    let ingressSwitchAttempts = 0
    let bridgeGatewayAtSwitch = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      if (url.pathname.endsWith('/__polyroute/control/activate')) gatewayControls.add(url.origin)
      if (url.pathname.endsWith('/__polyroute/ready') && headers.has('x-polyroute-control-token')) {
        if (!initialGatewayControl) { initialGatewayControl = url.origin; gatewayControls.add(url.origin) }
        if (failGatewayReadiness && url.origin === initialGatewayControl) {
          gatewayReadinessFailures += 1
          return new Response('injected live Gateway readiness failure', { status: 503 })
        }
        if (failIngressControl && !gatewayControls.has(url.origin)) {
          ingressControl ||= url.origin
          if (url.origin === ingressControl) return new Response('injected ingress control failure', { status: 503 })
        }
      }
      if (url.pathname.endsWith('/__polyroute/control/reload') && typeof init?.body === 'string'
        && init.body.includes('"endpoint"') && !gatewayControls.has(url.origin)) {
        if (failGatewayReadiness && bridgeGatewayAtSwitch === 0) {
          bridgeGatewayAtSwitch = Number((await (await realFetch(base + '/bridgepid')).json() as { pid: number }).pid)
        }
        if (failIngressControl) {
          ingressControl ||= url.origin
          if (url.origin === ingressControl && ++ingressSwitchAttempts < 3) {
            return new Response('injected ingress switch failure', { status: 503 })
          }
        }
      }
      return realFetch(input, init)
    })

    const beforeGatewayRecovery = runtime.status()
    await expect.poll(() => runtime!.status().gatewayPid, { timeout: 30000, interval: 100 }).not.toBe(beforeGatewayRecovery.gatewayPid)
    failGatewayReadiness = false
    expect(gatewayReadinessFailures).toBeGreaterThanOrEqual(3)
    expect(bridgeGatewayAtSwitch).toBe(beforeGatewayRecovery.gatewayPid)
    expect(runtime.status().nodePid).not.toBe(beforeGatewayRecovery.nodePid)
    expect(runtime.status().ingressPid).toBe(beforeGatewayRecovery.ingressPid)
    expect((await (await request('/bridgepid')).json()).pid).toBe(runtime.status().gatewayPid)

    failIngressControl = true
    await vi.waitFor(() => expect(ingressSwitchAttempts).toBeGreaterThanOrEqual(3), { timeout: 30000, interval: 50 })
    failIngressControl = false
    expect(ingressSwitchAttempts).toBe(3)
    expect(runtime.status().ingressPid).toBe(beforeGatewayRecovery.ingressPid)
    expect(await (await request('/health')).text()).toBe('go-ok')

    vi.restoreAllMocks()
    const beforeClose = runtime.status()
    let closeAckLost = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (!closeAckLost && url.endsWith('/__polyroute/control/reload')
        && typeof init?.body === 'string' && init.body.includes('"nodeEndpoint"')) {
        const response = await realFetch(input, init)
        if (response.ok) {
          await response.text()
          closeAckLost = true
          throw new Error('injected pending recovery acknowledgement loss')
        }
        return response
      }
      return realFetch(input, init)
    })
    process.kill(beforeClose.nodePid, 'SIGTERM')
    await vi.waitFor(() => expect(closeAckLost).toBe(true), { timeout: 15000, interval: 50 })
    const pendingResponse = await request('/nodepid')
    expect(pendingResponse.status).toBe(200)
    const pendingCandidatePid = Number(await pendingResponse.text())
    expect(pendingCandidatePid).not.toBe(beforeClose.nodePid)
    const closingRuntime = runtime
    await closingRuntime.close()
    runtime = undefined
    expect(() => process.kill(pendingCandidatePid, 0)).toThrow()
  } finally {
    vi.restoreAllMocks()
    await runtime?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120000)
