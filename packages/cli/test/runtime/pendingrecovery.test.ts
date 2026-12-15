import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { loadGeneration } from '../../dist/generation/build.js'
import { createSupervisor } from '../../dist/runtime/supervisor.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-pending-recovery-'))
  await mkdir(join(root, 'src/routes/value'), { recursive: true })
  await writeFile(join(root, 'package.json'), '{"name":"pending-recovery","type":"module"}')
  await writeFile(join(root, 'go.mod'), 'module example.com/pendingrecovery\n\ngo 1.26.0\n')
  await writeFile(join(root, 'src/routes/value/route.go'), 'package value\nimport("fmt";"net/http";"os")\nfunc GET(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,os.Getpid())}\n')
  await writeFile(join(root, 'app.mjs'), 'export default async function(app){app.get("/node",async()=>String(process.pid))}\n')
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ plugins: [{ name: 'app', module: './app.mjs' }] }))
  const built = await buildCommand(root)
  const generation = await loadGeneration(join(root, '.polyroute/builds'), built.generationId)
  const runtime = createSupervisor(root, join(root, '.polyroute/builds'), () => {})
  await runtime.activate(generation, '127.0.0.1:0')
  const initial = runtime.status(generation)
  const pointer = await readFile(join(root, '.polyroute/current.json'), 'utf8')
  const realFetch = globalThis.fetch
  let clock = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
  return {
    root, generation, runtime, initial, pointer, realFetch,
    activeNodeProcess() { return runtime.supervisor.getActiveNode().process as { pid: number; exitCode: number | null; signalCode: string | null } },
    activeGatewayProcess() { return runtime.supervisor.getActiveGateway().process as { pid: number; exitCode: number | null; signalCode: string | null } },
    advance(ms = 31000) { clock += ms },
    async checkPointer() { expect(await readFile(join(root, '.polyroute/current.json'), 'utf8')).toBe(pointer) },
    async close() { vi.restoreAllMocks(); await runtime.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }) },
  }
}

async function killed(pid: number) {
  process.kill(pid)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
}

it('recovers a dead Gateway while a Node reload acknowledgement is pending', async () => {
  const app = await fixture()
  try {
    let lost = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (!lost && typeof init?.body === 'string' && init.body.includes('"nodeEndpoint"')) {
        const response = await app.realFetch(input, init)
        if (response.ok) { await response.text(); lost = true; throw new Error('lost Node reload ACK') }
        return response
      }
      return app.realFetch(input, init)
    })
    await killed(app.initial.nodePid)
    await vi.waitFor(() => expect(app.activeNodeProcess().exitCode).not.toBeNull(), { timeout: 5000 })
    await expect(app.runtime.recoverGateway(app.generation)).rejects.toThrow('lost Node reload ACK')
    const candidatePid = Number(await (await app.realFetch('http://' + app.initial.publicAddress + '/node')).text())
    expect(candidatePid).not.toBe(app.initial.nodePid)
    await killed(app.initial.gatewayPid)
    await vi.waitFor(() => expect(app.activeGatewayProcess().exitCode).not.toBeNull(), { timeout: 5000 })
    await vi.waitFor(async () => {
      app.advance()
      await app.runtime.recoverGateway(app.generation).catch(() => false)
      expect(app.runtime.status(app.generation).gatewayPid).not.toBe(app.initial.gatewayPid)
    }, { timeout: 10000, interval: 100 })
    const current = app.runtime.status(app.generation)
    expect(current.nodePid).toBe(candidatePid)
    expect(current.ingressPid).toBe(app.initial.ingressPid)
    expect(Number(await (await app.realFetch('http://' + current.publicAddress + '/node')).text())).toBe(candidatePid)
    await app.checkPointer()
  } finally { await app.close() }
}, 120000)

it('stops an unpublished Gateway and Node when candidate readiness is rejected', async () => {
  const app = await fixture()
  try {
    const candidates: { process: { pid?: number }; gateway: { process: { pid?: number } } }[] = []
    const startNode = app.runtime.supervisor.startNode
    vi.spyOn(app.runtime.supervisor, 'startNode').mockImplementation(async (...args) => {
      const node = await startNode(...args)
      candidates.push(node)
      return node
    })
    const readNode = app.runtime.supervisor.readNodeReadiness
    vi.spyOn(app.runtime.supervisor, 'readNodeReadiness').mockImplementation(async node => {
      if (node.process.pid !== app.initial.nodePid) throw new Error('candidate Node rejected')
      return readNode(node)
    })
    vi.spyOn(app.runtime.supervisor, 'readGatewayReadiness').mockRejectedValue(new Error('old Gateway not ready'))
    expect(await app.runtime.recoverGateway(app.generation)).toBe(false)
    app.advance(2500)
    expect(await app.runtime.recoverGateway(app.generation)).toBe(false)
    app.advance(2500)
    await expect(app.runtime.recoverGateway(app.generation)).rejects.toThrow('Replacement Node readiness')
    expect(candidates).toHaveLength(1)
    expect(() => process.kill(candidates[0]!.gateway.process.pid!, 0)).toThrow()
    await vi.waitFor(() => {
      expect(() => process.kill(candidates[0]!.process.pid!, 0)).toThrow()
      expect(() => process.kill(candidates[0]!.gateway.process.pid!, 0)).toThrow()
    }, { timeout: 5000 })
    await app.checkPointer()
  } finally { await app.close() }
}, 120000)

it('restarts an unavailable Ingress control listener during pending Gateway recovery', async () => {
  const app = await fixture()
  try {
    const attemptedTargets: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('"endpoint"')) {
        attemptedTargets.push(init.body)
        return new Response('persistent ingress control failure', { status: 503 })
      }
      return app.realFetch(input, init)
    })
    await killed(app.initial.gatewayPid)
    await vi.waitFor(() => {
      const child = app.activeGatewayProcess()
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    }, { timeout: 5000 })
    await expect(app.runtime.recoverGateway(app.generation)).rejects.toThrow('Ingress target switch failed')
    for (let index = 0; index < 3; index++) {
      app.advance()
      await app.runtime.recoverGateway(app.generation).catch(() => false)
    }
    const current = app.runtime.status(app.generation)
    expect(current.ingressPid).not.toBe(app.initial.ingressPid)
    expect(current.gatewayPid).not.toBe(app.initial.gatewayPid)
    expect(current.nodePid).toBe(app.initial.nodePid)
    expect(new Set(attemptedTargets).size).toBe(1)
    expect(Number(await (await app.realFetch('http://' + current.publicAddress + '/value')).text())).toBe(current.gatewayPid)
    await app.checkPointer()
  } finally { await app.close() }
}, 120000)

it('drops an old pending Ingress target after a Gateway is replaced', async () => {
  const app = await fixture()
  try {
    let oldTarget = ''
    let ingressProbeFailed = true
    const gatewayControls = new Set<string>()
    const initialControl = (app.runtime.supervisor.getActiveGateway() as { controlAddress: string }).controlAddress
    gatewayControls.add('http://' + initialControl)
    const targets: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers)
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname.endsWith('/__polyroute/control/activate')) gatewayControls.add(url.origin)
      if (url.pathname.endsWith('/__polyroute/ready') && headers.has('x-polyroute-control-token')
        && !gatewayControls.has(url.origin) && ingressProbeFailed) {
        return new Response('ingress probe failed', { status: 503 })
      }
      if (typeof init?.body === 'string' && init.body.includes('"endpoint"')) {
        const target = JSON.parse(init.body) as { endpoint: string }
        targets.push(target.endpoint)
        if (!oldTarget) { oldTarget = target.endpoint; return new Response('old target switch failed', { status: 503 }) }
        if (target.endpoint === oldTarget) return new Response('stale backend target', { status: 503 })
      }
      return app.realFetch(input, init)
    })
    await expect(app.runtime.recoverGateway(app.generation)).rejects.toThrow('Ingress target switch failed')
    expect(targets).toHaveLength(1)
    await killed(app.initial.gatewayPid)
    await vi.waitFor(() => expect(app.activeGatewayProcess().exitCode).not.toBeNull(), { timeout: 5000 })
    ingressProbeFailed = false
    app.advance()
    await expect(app.runtime.recoverGateway(app.generation)).resolves.toBe(true)
    const replacement = app.runtime.status(app.generation)
    app.advance(1500)
    await expect(app.runtime.recoverGateway(app.generation)).resolves.toBe(false)
    expect(targets).toHaveLength(2)
    expect(targets[0]).toBe(oldTarget)
    expect(targets[1]).not.toBe(oldTarget)
    expect(Number(await (await app.realFetch('http://' + replacement.publicAddress + '/value')).text())).toBe(replacement.gatewayPid)
    expect(app.runtime.status(app.generation).ingressPid).toBe(app.initial.ingressPid)
    await app.checkPointer()
  } finally { await app.close() }
}, 120000)

it('restores an exited Ingress while a Node reload acknowledgement is pending', async () => {
  const app = await fixture()
  try {
    let lost = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const response = await app.realFetch(input, init)
      if (!lost && typeof init?.body === 'string' && init.body.includes('"nodeEndpoint"') && response.ok) {
        await response.text(); lost = true; throw new Error('lost Node reload ACK')
      }
      return response
    })
    await killed(app.initial.nodePid)
    await vi.waitFor(() => expect(app.activeNodeProcess().exitCode).not.toBeNull(), { timeout: 5000 })
    await expect(app.runtime.recoverGateway(app.generation)).rejects.toThrow('lost Node reload ACK')
    const candidate = Number(await (await app.realFetch('http://' + app.initial.publicAddress + '/node')).text())
    await killed(app.initial.ingressPid!)
    app.advance()
    expect(await app.runtime.recoverGateway(app.generation)).toBe(true)
    const current = app.runtime.status(app.generation)
    expect(current.nodePid).toBe(candidate)
    expect(current.gatewayPid).toBe(app.initial.gatewayPid)
    expect(current.ingressPid).not.toBe(app.initial.ingressPid)
    expect(current.publicAddress).toBe(app.initial.publicAddress)
    expect(Number(await (await app.realFetch('http://' + current.publicAddress + '/node')).text())).toBe(candidate)
    expect(app.runtime.recoveryReady()).toBe(true)
    await app.checkPointer()
  } finally { await app.close() }
}, 120000)

it('restarts persistent Ingress control failure without replacing the pending Node again', async () => {
  const app = await fixture()
  try {
    const targets: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('"endpoint"')) {
        targets.push(init.body)
        return new Response('ingress control unavailable', { status: 503 })
      }
      return app.realFetch(input, init)
    })
    await killed(app.initial.nodePid)
    await vi.waitFor(() => expect(app.activeNodeProcess().exitCode).not.toBeNull(), { timeout: 5000 })
    await expect(app.runtime.recoverGateway(app.generation)).rejects.toThrow('Ingress target switch failed')
    const candidate = Number(await (await app.realFetch('http://' + app.initial.publicAddress + '/node')).text())
    for (let retry = 0; retry < 3; retry++) {
      app.advance()
      await app.runtime.recoverGateway(app.generation).catch(() => false)
    }
    const current = app.runtime.status(app.generation)
    expect(current.nodePid).toBe(candidate)
    expect(current.gatewayPid).toBe(app.initial.gatewayPid)
    expect(current.ingressPid).not.toBe(app.initial.ingressPid)
    expect(current.publicAddress).toBe(app.initial.publicAddress)
    expect(new Set(targets).size).toBe(1)
    expect(app.runtime.recoveryReady()).toBe(true)
    expect(Number(await (await app.realFetch('http://' + current.publicAddress + '/node')).text())).toBe(candidate)
    await app.checkPointer()
  } finally { await app.close() }
}, 120000)
