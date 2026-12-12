import { randomBytes, randomInt } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { cpus, platform, release, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildGateway } from '../../packages/go/dist/index.js'
import { createGoBridgeClient } from '../../packages/node/dist/index.js'
import { prepareFixture } from '../../packages/go/test/poc/bridge/support.ts'
import { createAdmission, jsonPayload, measureWorkload } from './metrics.mjs'
import { sampleProcess } from './process.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const execute = promisify(execFile)
const flags = Object.fromEntries(process.argv.slice(2).map(value => { const [key, ...rest] = value.replace(/^--/, '').split('='); return [key, rest.length ? rest.join('=') : true] }))
const smoke = Boolean(flags.smoke)
const stress = Boolean(flags.stress)
const list = (name, defaults) => String(flags[name] ?? defaults).split(',').map(Number)
const settings = { stress, sizes: list('sizes', smoke ? '256' : '256,4096,65536,524288'),
  concurrency: list('concurrencies', smoke ? '1' : '1,16,64,256'),
  trials: Number(flags.trials ?? (smoke ? 1 : 3)), warmupMs: Number(flags['warmup-ms'] ?? (smoke ? 1000 : 3000)),
  durationMs: Number(flags['duration-ms'] ?? (smoke ? 3000 : 10000)),
  cases: String(flags.cases ?? 'http-json,ipc-json,ipc-bytes').split(',') }
for (const value of [...settings.sizes, ...settings.concurrency, settings.trials, settings.durationMs]) if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid benchmark limits')
if (settings.sizes.some(n => n > 1048576) || settings.concurrency.some(n => n > 256) || settings.trials > 10 || settings.durationMs > 60000
  || !Number.isSafeInteger(settings.warmupMs) || settings.warmupMs < 0 || settings.warmupMs > 60000
  || settings.cases.some(name => !['http-json', 'ipc-json', 'ipc-bytes', 'ipc-protobuf'].includes(name))) throw new Error('Unsupported benchmark configuration')
if (settings.cases.includes('http-json')) throw new Error('Historical HTTP baseline requires checkout b606c72 (or the exact sourceCommit in the Stage A report). Current production uses IPC v2; select --cases=ipc-json,ipc-bytes for the old PoC, or use scripts/bridge/production.mjs for production modules.')
const output = resolve(root, String(flags.output ?? (smoke ? '.codex/bridge-smoke.json' : '.codex/bridge-matrix.json')))
await mkdir(dirname(output), { recursive: true })
const fixture = await prepareFixture()
let baseline
const report = { recordedAt: new Date().toISOString(), settings, machine: { node: process.version, os: platform(), release: release(),
  arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryBytes: totalmem() },
  notes: ['Windows runtime only on this host; Unix is not inferred from cross-compilation.',
    'The retired production HTTP baseline must be reproduced from its recorded historical checkout; this current-source run includes only PoC IPC cases.',
    'IPC bytes is opaque echo of the same serialized JSON bytes, not a Protobuf speed claim.',
    'Protobuf case separately includes application npm encode/decode and Go pricing calculation.',
    'Latency histogram rounds upward: 0.01ms below 100ms; 1ms above, capped at 20100ms.',
    'CPU counters exclude warmup. Peak RSS includes warmup and sampling setup, fresh Go process each row.',
    'Node RSS is a gauge; Go peak RSS is the OS process lifetime peak. No invented HTTP queue counters.'], rows: [] }
report.notes.push(stress ? 'Raw overload stress: no caller admission; 1ms retry delay. Do not compare as normal throughput.'
  : 'Every transport uses the SAME benchmark FIFO admission: min(64,floor(8MiB/(payloadBytes+4120))). Logical caller latency includes bounded waiting. This is workload control, not an SDK admission feature.')
report.machine.go = (await execute('go', ['version'], { windowsHide: true })).stdout.trim()
report.sourceCommit = (await execute('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true })).stdout.trim()
report.sourceStatus = (await execute('git', ['status', '--porcelain'], { cwd: root, windowsHide: true })).stdout.trim()
report.command = process.argv.slice(1)
const save = () => writeFile(output, JSON.stringify(report, null, 2) + '\n')

async function buildBaseline() {
  const bridge = { routes: [
    { method: 'POST', path: '/echo', package: 'example.com/bridgepoc/src/service', function: 'HTTPEcho' },
    { method: 'GET', path: '/stats', package: 'example.com/bridgepoc/src/service', function: 'HTTPStats' },
  ], maxRequestBodyBytes: 1048576, maxResponseBodyBytes: 1048576, requestTimeoutMs: 5000 }
  const built = await buildGateway({ projectRoot: fixture.directory, routes: [], gateway: { bridge }, outputPath: join(fixture.directory, 'baseline' + (process.platform === 'win32' ? '.exe' : '')) })
  const manifestPath = join(fixture.directory, 'manifest.json')
  await writeFile(manifestPath, JSON.stringify({ manifestVersion: 1, generationId: 'benchmark', nodeArtifactId: 'unused',
    gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: [] }))
  return { ...built, manifestPath }
}

async function startBaseline() {
  const token = randomBytes(24).toString('hex')
  const child = spawn(baseline.executablePath, ['--manifest', baseline.manifestPath, '--build-root', fixture.directory, '--bootstrap',
    '--control-addr', '127.0.0.1:0', '--control-token', randomBytes(24).toString('hex'), '--node-token', randomBytes(24).toString('hex')],
    { cwd: fixture.directory, env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const closed = once(child, 'close')
  let diagnostic = ''; child.stderr.on('data', data => { diagnostic += data })
  const lines = createInterface({ input: child.stdout })
  let timer
  try {
    const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw new Error(diagnostic || 'Baseline exited') }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Baseline startup deadline')), 5000) })])
    const startup = JSON.parse(line)
    if (startup.publicAddress !== '') throw new Error('Baseline opened a public listener')
    const client = createGoBridgeClient({ ...startup.bridge, token, gatewayArtifactId: baseline.gatewayArtifactId })
    return { pid: child.pid, client, async close() { await client.close(); child.kill(); await closed } }
  } catch (error) { child.kill(); await closed; throw error }
  finally { clearTimeout(timer); lines.close() }
}

try {
  const compiledPath = await fixture.compileBridge()
  const { connectBridge } = await import(pathToFileURL(compiledPath).href)
  if (settings.cases.includes('http-json')) baseline = await buildBaseline()
  const protobuf = createRequire(join(fixture.directory, 'package.json'))('protobufjs')
  const schema = protobuf.loadSync(join(fixture.directory, 'src/schema/quote.proto'))
  const Request = schema.lookupType('bridgepoc.QuoteRequest'), Response = schema.lookupType('bridgepoc.QuoteResponse')
  const jobs = []
  for (let trial = 1; trial <= settings.trials; trial++) for (const size of settings.sizes) for (const concurrency of settings.concurrency) for (const name of settings.cases) jobs.push({ trial, size, concurrency, name })
  for (let index = jobs.length - 1; index > 0; index--) { const other = randomInt(index + 1); [jobs[index], jobs[other]] = [jobs[other], jobs[index]] }
  report.order = jobs
  report.dependencies = JSON.parse(await readFile(join(fixture.directory, 'package.json'), 'utf8'))
  for (const job of jobs) {
    if (await access(resolve(root, '.codex/bridge-stop')).then(() => true, () => false)) break
    const value = jsonPayload(job.size), bytes = Buffer.from(JSON.stringify(value))
    const http = job.name === 'http-json'
    const server = http ? await startBaseline() : await fixture.start()
    const bridge = http ? server.client : await connectBridge(server.connection)
    const pid = http ? server.pid : server.child.pid
    const stats = async () => http ? (await bridge.request({ method: 'GET', path: '/stats' })).json() : bridge.callJson('service.stats', {})
    let before, after, processBefore, processAfter, queues
    const input = { accountId: '9223372036854775807', quantity: 2, attachment: Buffer.alloc(Math.min(job.size, 524288), 7) }
    const admittedConcurrency = stress ? job.concurrency : Math.max(1, Math.min(64, Math.floor((8 * 1024 * 1024) / (job.size + 4120))))
    const admit = createAdmission(admittedConcurrency)
    const result = await measureWorkload({ concurrency: job.concurrency, warmupMs: settings.warmupMs, durationMs: settings.durationMs,
      async call() { return admit(async () => {
        if (http) { const returned = await (await bridge.request({ method: 'POST', path: '/echo', json: value })).json(); if (returned.data !== value.data) throw new Error('HTTP result mismatch') }
        else if (job.name === 'ipc-json') { const returned = await bridge.callJson('echo.json', value); if (returned.data !== value.data) throw new Error('IPC JSON mismatch') }
        else if (job.name === 'ipc-bytes') { const returned = await bridge.callBytes('echo.bytes', bytes); if (returned.length !== bytes.length || returned[0] !== bytes[0] || returned.at(-1) !== bytes.at(-1)) throw new Error('IPC bytes mismatch') }
        else { const encoded = Request.encode(Request.fromObject(input)).finish(); const returned = await bridge.callBytes('pricing.quote', encoded);
          const decoded = Response.toObject(Response.decode(returned), { longs: String }); if (decoded.totalMinor !== '250' || decoded.accountId !== input.accountId) throw new Error('Protobuf mismatch') }
      }) },
      async beforeMeasure() { before = await stats(); processBefore = await sampleProcess(pid) },
      async afterMeasure() { processAfter = await sampleProcess(pid); after = await stats(); queues = http ? null : await bridge.callJson('bridge.stats', {}) },
      async close() { if (!http) await bridge.close(); await server.close?.(); if (!http) await server.stop() },
    })
    if (!result.successes) throw new Error('No successful measured calls: ' + JSON.stringify({ job, result }))
    const row = { ...job, admittedConcurrency, ...result, jsonBytes: bytes.length, protobufRequestBytes: job.name === 'ipc-protobuf' ? Request.encode(Request.fromObject(input)).finish().length : null,
      goCpuMs: processAfter.cpuMs - processBefore.cpuMs, goRssBytes: processAfter.rssBytes, goLifetimePeakRssBytes: processAfter.peakRssBytes, processCounterSource: processAfter.source,
      goAllocatedBytes: after.totalAlloc - before.totalAlloc, goAllocations: after.mallocs - before.mallocs, goCollections: after.numGC - before.numGC, queues }
    report.rows.push(row); await save()
    console.log(JSON.stringify({ progress: report.rows.length + '/' + jobs.length, ...job, successPerSecond: Math.round(row.successPerSecond), p99Ms: row.p99Ms, errorRate: row.errorRate }))
  }
  report.isComplete = report.rows.length === jobs.length
  report[report.isComplete ? 'completedAt' : 'interruptedAt'] = new Date().toISOString(); await save()
  console.log('Saved benchmark report: ' + output)
} finally { await fixture.close() }
