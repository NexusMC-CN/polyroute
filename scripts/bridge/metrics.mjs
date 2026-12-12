import { performance } from 'node:perf_hooks'

/** Benchmark-only FIFO admission; waiting time remains part of caller latency. */
export function createAdmission(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new Error('Invalid admission limit')
  let active = 0
  const waiting = []
  return async action => {
    if (active >= limit) {
      if (waiting.length >= 256) throw new Error('Benchmark waiting limit exceeded')
      await new Promise(resolve => waiting.push(resolve))
    } else active++
    try { return await action() }
    finally { const next = waiting.shift(); if (next) next(); else active-- }
  }
}

export function jsonPayload(byteLength) {
  const overhead = Buffer.byteLength(JSON.stringify({ data: '' }))
  if (!Number.isSafeInteger(byteLength) || byteLength < overhead) throw new Error('Invalid JSON payload size')
  return { data: 'x'.repeat(byteLength - overhead) }
}

export function summarize(samples, durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error('Invalid measurement duration')
  const measured = samples.filter(sample => sample.phase === 'measure')
  const durations = measured.filter(sample => sample.ok).map(sample => sample.durationMs).sort((a, b) => a - b)
  const errorsByKind = {}
  for (const sample of measured) if (!sample.ok) errorsByKind[sample.kind ?? 'unknown'] = (errorsByKind[sample.kind ?? 'unknown'] ?? 0) + 1
  const percentile = p => durations.length ? durations[Math.ceil(durations.length * p) - 1] : null
  const successes = durations.length
  return { attempts: measured.length, successes, errors: measured.length - successes,
    errorsByKind, errorRate: measured.length ? (measured.length - successes) / measured.length : null,
    successPerSecond: successes / (durationMs / 1000),
    p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99) }
}

/** 0.01 ms resolution up to 100 ms, 1 ms above; bounded 244 KiB storage. */
export function createCollector() {
  const fine = new Float64Array(10001)
  const coarse = new Float64Array(20001)
  let successes = 0, errors = 0
  const errorsByKind = Object.create(null)
  function percentile(ratio) {
    if (!successes) return null
    const wanted = Math.ceil(successes * ratio)
    let count = 0
    for (let index = 0; index < fine.length; index++) { count += fine[index]; if (count >= wanted) return index / 100 }
    for (let index = 0; index < coarse.length; index++) { count += coarse[index]; if (count >= wanted) return 100 + index }
    return 20100
  }
  return {
    storageBytes: fine.byteLength + coarse.byteLength,
    record(durationMs, ok, kind = 'unknown') {
      if (!ok) { errors++; errorsByKind[kind] = (errorsByKind[kind] ?? 0) + 1; return }
      successes++
      if (durationMs <= 100) fine[Math.min(10000, Math.max(0, Math.ceil(durationMs * 100))) ]++
      else coarse[Math.min(20000, Math.ceil(durationMs - 100))]++
    },
    summary(durationMs) {
      if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error('Invalid measurement duration')
      const attempts = successes + errors
      return { attempts, successes, errors, errorsByKind: { ...errorsByKind }, errorRate: attempts ? errors / attempts : null,
        successPerSecond: successes / (durationMs / 1000), p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99) }
    },
  }
}

/** Separate warmup cohorts, await every call, and always release the workload.
 * @param {{call:()=>Promise<unknown>, close:()=>unknown, concurrency:number, warmupMs:number, durationMs:number, beforeMeasure?:()=>unknown, afterMeasure?:()=>unknown}} options
 */
export async function measureWorkload({ call, close, concurrency, warmupMs, durationMs, beforeMeasure, afterMeasure }) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || !Number.isFinite(warmupMs) || warmupMs < 0
    || !Number.isFinite(durationMs) || durationMs <= 0) throw new Error('Invalid workload limits')
  const collector = createCollector()
  let peakNodeRss = process.memoryUsage().rss
  const memoryTimer = setInterval(() => { peakNodeRss = Math.max(peakNodeRss, process.memoryUsage().rss) }, 100)
  try {
    async function cohort(phase, milliseconds) {
      const start = performance.now()
      const deadline = start + milliseconds
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (performance.now() < deadline) {
          const began = performance.now()
          try {
            await call()
            if (phase === 'measure') collector.record(performance.now() - began, true)
          } catch (error) {
            if (phase === 'measure') collector.record(performance.now() - began, false, error?.kind ?? 'unknown')
            // Immediate capacity rejection is not useful work. Avoid a reject-only busy loop.
            await new Promise(resolve => setTimeout(resolve, 1))
          }
        }
      }))
      return performance.now() - start
    }
    await cohort('warmup', warmupMs)
    await beforeMeasure?.()
    const beforeCpu = process.cpuUsage()
    const elapsedMs = await cohort('measure', durationMs)
    const cpu = process.cpuUsage(beforeCpu)
    await afterMeasure?.()
    return { ...collector.summary(elapsedMs), elapsedMs, nodeCpuMs: (cpu.user + cpu.system) / 1000,
      nodePeakRssBytes: Math.max(peakNodeRss, process.memoryUsage().rss) }
  } finally {
    clearInterval(memoryTimer)
    await close()
  }
}
