import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(observer, predicate) {
  const deadline = performance.now() + 2000
  while (performance.now() < deadline) {
    const stats = await observer.callJson('bridge.stats', {})
    if (predicate(stats)) return stats
    await pause(1)
  }
  throw new Error('Diagnostic state deadline')
}

export async function runCancellation(connection, connect) {
  const client = await connect(connection), observer = await connect(connection)
  const began = performance.now(), cpu = process.cpuUsage(), errors = {}, waves = []
  let cancelled = 0, peakExecuting = 0
  try {
    for (let wave = 0; wave < 3; wave++) {
      const controllers = Array.from({ length: 64 }, () => new AbortController())
      const calls = controllers.map(controller => client.callBytes('wait.bytes', new Uint8Array(), { signal: controller.signal }).then(() => 'unexpected-success', error => error.kind))
      const busy = await until(observer, stats => stats.executing === 64)
      peakExecuting = Math.max(peakExecuting, busy.executing)
      const start = performance.now()
      controllers.forEach(controller => controller.abort())
      for (const kind of await Promise.all(calls)) { errors[kind] = (errors[kind] ?? 0) + 1; if (kind === 'cancelled') cancelled++ }
      const idle = await until(observer, stats => stats.executing === 0 && stats.inFlight === 0)
      waves.push({ wave: wave + 1, drainMs: performance.now() - start, busy, idle })
    }
    const recovered = await observer.callJson('echo.json', true) === true
    const after = await observer.callJson('bridge.stats', {}), used = process.cpuUsage(cpu)
    return { cancelled, errors, peakExecuting, elapsedMs: performance.now() - began, nodeCpuMs: (used.user + used.system) / 1000,
      nodeRssBytes: process.memoryUsage().rss, waves, after, recovered }
  } finally { await client.close(); await observer.close() }
}

export async function runSlowReader(connection, connect, { openConnection, encodeFrame }) {
  const observer = await connect(connection), raw = await openConnection(connection)
  const started = performance.now(), cpu = process.cpuUsage()
  const closed = once(raw.socket, 'close').then(() => true, () => true)
  const writes = []
  let timer
  try {
    // Deliberately bypass SDK admission: this peer reads no responses for 2.3s.
    for (let index = 0; index < 24; index++) writes.push(new Promise(resolve => {
      raw.socket.write(encodeFrame({ kind: 3, mode: 1, requestId: BigInt(index + 1),
        metadata: { operation: 'echo.bytes', timeoutMs: 5000 }, payload: new Uint8Array(524288) }), error => resolve(!error))
    }))
    await pause(2300)
    raw.socket.on('data', () => {}); raw.socket.resume()
    await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Slow reader remained open')), 1500) })])
    const completedWrites = await Promise.all(writes)
    const recovered = await observer.callJson('echo.json', true) === true
    const queues = await until(observer, stats => stats.executing === 0), used = process.cpuUsage(cpu)
    return { closed: raw.socket.closed, observedCloseMs: performance.now() - started, readPauseMs: 2300,
      note: 'Paused socket observes close only after resuming; this is not an exact server deadline measurement.',
      attemptedPayloadBytes: 24 * 524288, completedWrites: completedWrites.filter(Boolean).length, queues, recovered,
      nodeCpuMs: (used.user + used.system) / 1000, nodeRssBytes: process.memoryUsage().rss }
  } finally { clearTimeout(timer); await raw.close(); await observer.close() }
}
