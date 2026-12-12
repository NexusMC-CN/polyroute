import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomInt } from 'node:crypto'
import { prepareFixture } from '../../packages/go/test/poc/bridge/support.ts'
import { createAdmission, createCollector, jsonPayload, measureWorkload } from './metrics.mjs'
import { environment } from './environment.mjs'
import { sampleProcess } from './process.mjs'
import { runCancellation, runSlowReader } from './faults.mjs'
export { runCancellation, runSlowReader } from './faults.mjs'

export async function runMixed(client, { mode, workload, concurrency = 16, warmupMs = 1000, durationMs = 3000 }) {
  if (!['json', 'bytes'].includes(mode) || !['small', 'large', 'mixed'].includes(workload)) throw new Error('Invalid mixed workload')
  const values = { small: jsonPayload(256), large: jsonPayload(524288) }
  const bytes = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Buffer.from(JSON.stringify(value))]))
  const collectors = { small: createCollector(), large: createCollector() }, admit = createAdmission(15)
  let collecting = false, index = 0
  const result = await measureWorkload({ concurrency, warmupMs, durationMs,
    async call() {
      const key = workload === 'mixed' ? (++index % 10 === 0 ? 'large' : 'small') : workload
      const measured = collecting, start = performance.now()
      try {
        await admit(async () => {
          const returned = mode === 'json' ? await client.callJson('echo.json', values[key]) : await client.callBytes('echo.bytes', bytes[key])
          if (mode === 'json' ? returned.data !== values[key].data : returned.length !== bytes[key].length || returned[0] !== bytes[key][0]) throw new Error('Mixed result mismatch')
        })
        if (measured) collectors[key].record(performance.now() - start, true)
      } catch (error) { if (measured) collectors[key].record(performance.now() - start, false, error.kind); throw error }
    },
    beforeMeasure() { collecting = true; index = 0 },
    afterMeasure() { collecting = false }, close() {},
  })
  return { mode, workload, concurrency, admittedConcurrency: 15, smallBytes: 256, largeBytes: 524288, ...result,
    classes: Object.fromEntries(Object.entries(collectors).map(([key, collector]) => [key, collector.summary(result.elapsedMs)])),
    queues: await client.callJson('bridge.stats', {}) }
}

async function main() {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const flags = Object.fromEntries(process.argv.slice(2).map(value => value.replace(/^--/, '').split('=')))
  const smoke = Object.hasOwn(flags, 'smoke'), settings = { trials: smoke ? 1 : 3, warmupMs: smoke ? 50 : 1000, durationMs: smoke ? 150 : 3000 }
  const output = resolve(root, flags.output || '.codex/bridge-load.json')
  await mkdir(dirname(output), { recursive: true })
  const fixture = await prepareFixture(), report = { ...await environment(root), settings, rows: [], faults: [], notes: [
    'Windows actual runtime. Mixed=9 small (256B) calls then 1 large (512KiB), counted by operation, not equal bandwidth.',
    'All controls and mixed runs share benchmark FIFO admission15 and16 logical callers. Waiting is included in each class latency.',
    'Each row/fault run has fresh Go process. Node process reused; Node RSS is a process gauge, not isolated incremental memory.',
    'Fault scenarios bypass normal workload admission deliberately; do not compare their rates as normal successful throughput.'
  ] }
  const save = () => writeFile(output, JSON.stringify(report, null, 2) + '\n')
  try {
    const compiled = pathToFileURL(await fixture.compileBridge())
    const connect = (await import(compiled.href)).connectBridge
    const transport = { ...(await import(new URL('./connection.js', compiled).href)), ...(await import(new URL('./frame.js', compiled).href)) }
    const jobs = []
    for (let trial = 1; trial <= settings.trials; trial++) for (const mode of ['json', 'bytes']) for (const workload of ['small', 'large', 'mixed']) jobs.push({ trial, mode, workload })
    for (let i = jobs.length - 1; i > 0; i--) { const j = randomInt(i + 1); [jobs[i], jobs[j]] = [jobs[j], jobs[i]] }
    report.order = jobs
    for (const job of jobs) {
      const server = await fixture.start(), client = await connect(server.connection)
      try {
        const row = await runMixed(client, { ...job, ...settings })
        report.rows.push({ ...job, ...row, goProcess: await sampleProcess(server.child.pid) }); await save()
        console.log(JSON.stringify({ progress: report.rows.length + '/' + jobs.length, ...job, successPerSecond: Math.round(row.successPerSecond), errors: row.errors, smallP99Ms: row.classes.small.p99Ms }))
      } finally { await client.close(); await server.stop() }
    }
    for (let trial = 1; trial <= settings.trials; trial++) for (const [name, run] of [['cancellation', runCancellation], ['slow-reader', (connection, connect) => runSlowReader(connection, connect, transport)]]) {
      const server = await fixture.start()
      try {
        report.faults.push({ trial, name, ...await run(server.connection, connect), goProcess: await sampleProcess(server.child.pid) }); await save()
        console.log(JSON.stringify({ fault: name, trial, recovered: report.faults.at(-1).recovered }))
      } finally { await server.stop() }
    }
    report.isComplete = true; report.completedAt = new Date().toISOString(); await save()
    console.log('Saved load report: ' + output)
  } finally { await fixture.close() }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
