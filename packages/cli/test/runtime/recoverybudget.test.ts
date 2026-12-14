import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { loadGeneration } from '../../dist/generation/build.js'
import { createSupervisor } from '../../dist/runtime/supervisor.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-recovery-budget-'))
  await mkdir(join(root, 'src/routes/value'), { recursive: true })
  await writeFile(join(root, 'package.json'), '{"name":"recovery-budget","type":"module"}')
  await writeFile(join(root, 'go.mod'), 'module example.com/recoverybudget\n\ngo 1.26.0\n')
  await writeFile(join(root, 'src/routes/value/route.go'), 'package value\nimport("fmt";"net/http";"os")\nfunc GET(w http.ResponseWriter,_ *http.Request){fmt.Fprint(w,os.Getpid())}\n')
  await writeFile(join(root, 'app.mjs'), [
    "import { writeFile } from 'node:fs/promises'",
    'export default async function(app) {',
    "  if (process.env.POLYROUTE_TEST_HANG_NODE_READY === '1') {",
    "    process.on('SIGTERM', () => {})",
    "    await writeFile(process.env.POLYROUTE_TEST_NODE_PID_FILE, String(process.pid))",
    '    await new Promise(() => {})',
    '  }',
    "  app.get('/node', async () => String(process.pid))",
    '}',
    '',
  ].join('\n'))
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ plugins: [{ name: 'app', module: './app.mjs' }] }))
  const built = await buildCommand(root)
  const generation = await loadGeneration(join(root, '.polyroute/builds'), built.generationId)
  const runtime = createSupervisor(root, join(root, '.polyroute/builds'), () => {})
  await runtime.activate(generation, '127.0.0.1:0')
  const initial = runtime.status(generation)
  const pidMarker = join(root, 'candidate-node.pid')
  return {
    root, generation, runtime, initial, pidMarker,
    async close() {
      vi.restoreAllMocks()
      await runtime.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    try { await readFile(path); return }
    catch { await new Promise(resolve => setTimeout(resolve, 20)) }
  }
  throw new Error('Timed out waiting for ' + path)
}

async function waitForExit(pid: number): Promise<void> {
  const deadline = performance.now() + 5000
  while (performance.now() < deadline) {
    try { process.kill(pid, 0) }
    catch { return }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('Child process ' + pid + ' did not exit')
}

let app: Awaited<ReturnType<typeof fixture>>
let previousHang: string | undefined
let previousMarker: string | undefined

beforeEach(async () => {
  previousHang = process.env.POLYROUTE_TEST_HANG_NODE_READY
  previousMarker = process.env.POLYROUTE_TEST_NODE_PID_FILE
  delete process.env.POLYROUTE_TEST_HANG_NODE_READY
  delete process.env.POLYROUTE_TEST_NODE_PID_FILE
  app = await fixture()
}, 120000)

afterEach(async () => {
  if (previousHang === undefined) delete process.env.POLYROUTE_TEST_HANG_NODE_READY
  else process.env.POLYROUTE_TEST_HANG_NODE_READY = previousHang
  if (previousMarker === undefined) delete process.env.POLYROUTE_TEST_NODE_PID_FILE
  else process.env.POLYROUTE_TEST_NODE_PID_FILE = previousMarker
  if (app) await app.close()
})

it('bounds recovery after a candidate announces boot but never reports ready', async () => {
  process.env.POLYROUTE_TEST_HANG_NODE_READY = '1'
  process.env.POLYROUTE_TEST_NODE_PID_FILE = app.pidMarker
  process.kill(app.initial.nodePid)
  await waitForExit(app.initial.nodePid)
  await vi.waitFor(() => {
    const child = app.runtime.supervisor.getActiveNode().process as { exitCode: number | null; signalCode: string | null }
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })

  const startedAt = performance.now()
  const attempt = app.runtime.recoverGateway(app.generation)
  await waitForFile(app.pidMarker, 10000)
  const candidatePid = Number(await readFile(app.pidMarker, 'utf8'))
  await expect(attempt).rejects.toThrow()

  expect(performance.now() - startedAt).toBeLessThanOrEqual(30000)
  await waitForExit(candidatePid)
  expect(app.runtime.recoveryReady()).toBe(false)
}, 40000)

it('cancels a pending not-ready candidate and closes all tracked processes', async () => {
  process.env.POLYROUTE_TEST_HANG_NODE_READY = '1'
  process.env.POLYROUTE_TEST_NODE_PID_FILE = app.pidMarker
  process.kill(app.initial.nodePid)
  await waitForExit(app.initial.nodePid)
  await vi.waitFor(() => {
    const child = app.runtime.supervisor.getActiveNode().process as { exitCode: number | null; signalCode: string | null }
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })
  const attempt = app.runtime.recoverGateway(app.generation).catch(error => error)
  await waitForFile(app.pidMarker, 5000)
  const candidatePid = Number(await readFile(app.pidMarker, 'utf8'))

  const startedAt = performance.now()
  await app.runtime.close()
  const closeMs = performance.now() - startedAt
  await expect(attempt).resolves.toBeInstanceOf(Error)

  expect(closeMs).toBeLessThan(10000)
  for (const pid of [candidatePid, app.initial.gatewayPid, app.initial.ingressPid!]) {
    await waitForExit(pid)
  }
}, 15000)
