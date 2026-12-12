import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { cpus, release, totalmem } from 'node:os'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { connectIpcGoBridge } from '../../packages/node/dist/bridge/ipc/client.js'
import { prepareProduction } from '../../packages/go/test/poc/bridge/production/support.ts'

const options = Object.fromEntries(process.argv.slice(2).map(argument => {
  if (!argument.startsWith('--') || !argument.includes('=')) throw new Error('Expected --name=value')
  const split = argument.indexOf('='); return [argument.slice(2, split), argument.slice(split + 1)]
}))
const number = (name, fallback, minimum, maximum) => {
  const value = Number(options[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('Invalid ' + name)
  return value
}
const duration = number('duration-ms', 1000, 20, 30000), warmup = number('warmup-ms', 250, 0, 10000), trials = number('trials', 3, 1, 10)
const concurrencies = (options.concurrencies ?? '16,64').split(',').map(value => {
  const parsed = Number(value); if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 256) throw new Error('Invalid concurrency'); return parsed
})
const output = resolve(options.output ?? '.codex/production-ipc-samples.json')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim()
const report = {
  protocol: 2, isComplete: false, startedAt: new Date().toISOString(), sourceCommit: git('rev-parse', 'HEAD'), sourceStatus: git('status', '--porcelain'),
  platform: { os: process.platform, release: release(), arch: process.arch, cpu: cpus()[0]?.model, logicalCPUs: cpus().length, memoryBytes: totalmem(), node: process.version, go: execFileSync('go', ['version'], { encoding: 'utf8', windowsHide: true }).trim() },
  parameters: { durationMs: duration, warmupMs: warmup, trials, concurrencies, sizes: [256, 524288], mixed: '8 small : 1 large', admissionBytes: 7 * 1024 * 1024, admissionCalls: 64 },
  notes: ['Production IPC modules in an independent readonly application; standalone module sampling does not exercise generated Gateway or CLI startup, updates, or rollback.', 'Shared FIFO admission reserves payloadBytes + 4120, caps 7 MiB and 64 calls, and includes admission wait in latency.', 'The 7 MiB cap leaves room for the JSON client conservative pre-encoding reserve. Capacity is independently tested.', 'JSON returns parsed values; bytes returns the same JSON representation without parsing. This is not a pure transport comparison.', 'Throughput includes drain time. Only successes contribute to throughput and latency. Warmup is fully drained.', 'Process-wide memory and CPU are not attributed; runtime internal counters are not exposed.'],
  rows: [],
}
const summary = values => {
  const sorted = values.slice().sort((a, b) => a - b)
  const at = fraction => sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] : null
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) }
}
function admission() {
  const queue = []; let calls = 0, bytes = 0, peakCalls = 0, peakBytes = 0
  function pump() {
    while (queue.length && calls < 64 && bytes + queue[0].cost <= 7 * 1024 * 1024) {
      const entry = queue.shift(); calls++; bytes += entry.cost
      peakCalls = Math.max(peakCalls, calls); peakBytes = Math.max(peakBytes, bytes)
      entry.resolve(() => { calls--; bytes -= entry.cost; pump() })
    }
  }
  return { take: cost => new Promise(resolve => { queue.push({ cost, resolve }); pump() }), peaks: () => ({ peakCalls, peakBytes }) }
}
const representations = new Map([256, 524288].map(size => {
  const value = 'x'.repeat(size - 2); return [size, { json: value, bytes: Buffer.from(JSON.stringify(value)) }]
}))
async function measure(client, mode, workload, concurrency, milliseconds) {
  const gate = admission(), latency = [], waiting = [], bySize = { small: { successes: 0, latency: [] }, large: { successes: 0, latency: [] } }, errors = {}
  let successes = 0, sequence = 0
  const started = performance.now(), until = started + milliseconds
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < until) {
      const index = sequence++, size = workload === 'small' ? 256 : workload === 'large' ? 524288 : index % 9 === 8 ? 524288 : 256
      const payload = representations.get(size), began = performance.now(), release = await gate.take(size + 4120), admitted = performance.now()
      try {
        if (mode === 'json') await client.callJson('echo.json', payload.json)
        else await client.callBytes('echo.bytes', payload.bytes)
        const elapsed = performance.now() - began, bucket = size === 256 ? bySize.small : bySize.large
        successes++; latency.push(elapsed); waiting.push(admitted - began); bucket.successes++; bucket.latency.push(elapsed)
      } catch (error) { const key = error.kind ?? 'unknown'; errors[key] = (errors[key] ?? 0) + 1 }
      finally { release() }
    }
  }))
  const elapsedMs = performance.now() - started
  return { mode, workload, logicalConcurrency: concurrency, elapsedMs, successes, errors, successesPerSecond: successes / (elapsedMs / 1000), latencyMs: summary(latency), queueMs: summary(waiting), admission: gate.peaks(), bySize: Object.fromEntries(Object.entries(bySize).map(([name, value]) => [name, { successes: value.successes, latencyMs: summary(value.latency) }])) }
}
let application
try {
  application = await prepareProduction()
  const order = []
  for (let trial = 1; trial <= trials; trial++) for (const concurrency of concurrencies) for (const mode of ['json', 'bytes']) for (const workload of ['small', 'large', 'mixed']) order.push({ trial, concurrency, mode, workload })
  // Keep the exact randomized execution order in the report.
  for (let index = order.length - 1; index > 0; index--) { const other = Math.floor(Math.random() * (index + 1)); [order[index], order[other]] = [order[other], order[index]] }
  report.order = order
  for (const item of order) {
    const host = await application.start(), client = await connectIpcGoBridge(host.connection)
    try {
      if (warmup) await measure(client, item.mode, item.workload, item.concurrency, warmup)
      const row = { trial: item.trial, ...await measure(client, item.mode, item.workload, item.concurrency, duration) }
      report.rows.push(row)
      process.stdout.write(JSON.stringify({ trial: row.trial, mode: row.mode, workload: row.workload, concurrency: row.logicalConcurrency, successes: row.successes, errors: row.errors }) + String.fromCharCode(10))
    } finally { await client.close(); await host.stop() }
  }
  report.isComplete = report.rows.length === 6 * concurrencies.length * trials
} finally {
  await application?.close()
  report.finishedAt = new Date().toISOString()
  await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + String.fromCharCode(10))
}
