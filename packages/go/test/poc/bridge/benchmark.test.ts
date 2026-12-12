import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

it('loads standalone workload tools in native Node without relying on the test transpiler', async () => {
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])',
    new URL('../../../../../scripts/bridge/load.mjs', import.meta.url).href], { windowsHide: true })
})
it('requires the recorded historical checkout for the retired production HTTP baseline', async () => {
  const root = fileURLToPath(new URL('../../../../../', import.meta.url))
  await expect(promisify(execFile)(process.execPath, ['scripts/bridge/benchmark.mjs', '--cases=http-json', '--sizes=256', '--concurrencies=1', '--duration-ms=20', '--warmup-ms=0', '--trials=1'], { cwd: root, windowsHide: true, timeout: 120000 })).rejects.toThrow(/historical.*checkout|checkout.*b606c72/i)
}, 120000)

async function metrics() {
  const value = await import('../../../../../scripts/bridge/metrics.mjs').catch(() => undefined)
  expect(value, 'benchmark accounting must distinguish warmup, errors and successful samples').toBeDefined()
  return value!
}

it('creates an exact UTF-8 JSON payload for every requested benchmark size', async () => {
  const { jsonPayload } = await metrics()
  for (const size of [256, 4096, 65536, 524288]) {
    const value = jsonPayload(size)
    expect(Buffer.byteLength(JSON.stringify(value))).toBe(size)
    expect(value).toEqual({ data: expect.any(String) })
  }
  expect(() => jsonPayload(1)).toThrow()
})

it('excludes warmup and rejected calls from successful throughput and latency', async () => {
  const { summarize } = await metrics()
  const result = summarize([
    { phase: 'warmup', durationMs: 999, ok: true },
    { phase: 'measure', durationMs: 1, ok: true },
    { phase: 'measure', durationMs: 2, ok: true },
    { phase: 'measure', durationMs: 3, ok: true },
    { phase: 'measure', durationMs: 50, ok: false, kind: 'overload' },
  ], 2000)
  expect(result).toMatchObject({ attempts: 4, successes: 3, errors: 1, errorRate: 0.25,
    successPerSecond: 1.5, p50Ms: 2, p95Ms: 3, p99Ms: 3, errorsByKind: { overload: 1 } })
})

it('reports empty samples without manufacturing zero-latency successful results', async () => {
  const { summarize } = await metrics()
  expect(summarize([], 1000)).toMatchObject({ attempts: 0, successes: 0, errors: 0,
    successPerSecond: 0, errorRate: null, p50Ms: null, p95Ms: null, p99Ms: null })
  expect(() => summarize([], 0)).toThrow()
})

it('drains and closes a failing workload without counting it as successful work', async () => {
  const { measureWorkload } = await metrics()
  let active = 0, calls = 0, closed = false
  const result = await measureWorkload({ concurrency: 3, warmupMs: 5, durationMs: 20,
    async call() { active++; calls++; await new Promise(resolve => setTimeout(resolve, 1)); active--; throw Object.assign(new Error('full'), { kind: 'overload' }) },
    async close() { expect(active).toBe(0); closed = true },
  })
  expect(calls).toBeGreaterThan(0)
  expect(closed).toBe(true)
  expect(result.successes).toBe(0)
  expect(result.errors).toBeGreaterThan(0)
  expect(result.errorsByKind.overload).toBe(result.errors)
})

it('keeps latency storage bounded while accounting for every success and overload', async () => {
  const { createCollector } = await metrics()
  const collector = createCollector()
  for (let index = 0; index < 100000; index++) collector.record(0.125, true)
  collector.record(5, false, 'overload')
  expect(collector.summary(1000)).toMatchObject({ attempts: 100001, successes: 100000, errors: 1,
    successPerSecond: 100000, p50Ms: 0.13, p95Ms: 0.13, p99Ms: 0.13 })
  expect(collector.storageBytes).toBeLessThan(256 * 1024)
})

it('samples the requested live process without mislabelling Node CPU as Go CPU', async () => {
  const sampler = await import('../../../../../scripts/bridge/process.mjs').catch(() => undefined)
  expect(sampler, 'child process sampling must be implemented').toBeDefined()
  const value = await sampler!.sampleProcess(process.pid)
  expect(value.pid).toBe(process.pid)
  expect(value.cpuMs).toBeGreaterThanOrEqual(0)
  expect(value.rssBytes).toBeGreaterThan(0)
  expect(value.source).toMatch(/Get-Process|proc|ps/)
  await expect(sampler!.sampleProcess(-1)).rejects.toThrow()
// Leave room for the sampler's OS-command timeout and child cleanup; this test
// checks the requested process/counters, not PowerShell cold-start performance.
}, 45000)

it('runs process counter sampling outside the measured cohort and always closes afterward', async () => {
  const { measureWorkload } = await metrics()
  const events: string[] = []
  await measureWorkload({ concurrency: 1, warmupMs: 0, durationMs: 5,
    beforeMeasure: async () => { events.push('before') },
    call: async () => { expect(events).toEqual(['before']); await new Promise(resolve => setTimeout(resolve, 1)) },
    afterMeasure: async () => { events.push('after') }, close: async () => { events.push('close') },
  })
  expect(events).toEqual(['before', 'after', 'close'])
})

it('bounds admitted work while including caller waiting and releases a failed slot', async () => {
  const { createAdmission } = await metrics()
  expect(createAdmission).toBeTypeOf('function')
  const admit = createAdmission(2)
  let active = 0, peak = 0
  await Promise.all(Array.from({ length: 12 }, () => admit(async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 1)); active-- })))
  expect(peak).toBe(2)
  await expect(admit(async () => { throw new Error('failed') })).rejects.toThrow('failed')
  expect(await admit(async () => 1)).toBe(1)
})
