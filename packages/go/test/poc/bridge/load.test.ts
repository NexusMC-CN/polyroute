import { afterAll, beforeAll, expect, it } from 'vitest'
import { connectBridge } from '../../../../../fixtures/bridge-ipc/src/bridge/client.js'
import { openConnection } from '../../../../../fixtures/bridge-ipc/src/bridge/connection.js'
import { encodeFrame } from '../../../../../fixtures/bridge-ipc/src/bridge/frame.js'
import { prepareFixture, type PreparedFixture, type FixtureServer } from './support.js'

let fixture: PreparedFixture, server: FixtureServer
beforeAll(async () => { fixture = await prepareFixture(); server = await fixture.start() }, 120000)
afterAll(async () => { await fixture?.close() })
async function load() {
  const module = await import('../../../../../scripts/bridge/load.mjs').catch(() => undefined)
  expect(module, 'mixed and fault workload evidence must be implemented').toBeDefined()
  return module!
}

it('records each mixed payload class while keeping logical waiting in measured latency', async () => {
  const module = await load(), client = await connectBridge(server.connection)
  try {
    const result = await module.runMixed(client, { mode: 'bytes', workload: 'mixed', concurrency: 16, warmupMs: 0, durationMs: 150 })
    expect(result.errors).toBe(0)
    expect(result.classes.small.successes).toBeGreaterThan(0)
    expect(result.classes.large.successes).toBeGreaterThan(0)
    expect(result.classes.small.successes + result.classes.large.successes).toBe(result.successes)
    expect(result.queues.peakQueuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
  } finally { await client.close() }
})

it('measures cancellation storms through real Go execution and recovery', async () => {
  const module = await load()
  const result = await module.runCancellation(server.connection, connectBridge)
  expect(result.cancelled).toBe(192)
  expect(result.errors).toEqual({ cancelled: 192 })
  expect(result.peakExecuting).toBe(64)
  expect(result.after.executing).toBe(0)
  expect(result.recovered).toBe(true)
}, 10000)

it('measures a stalled reader closing with bounded output and an independently usable session', async () => {
  const module = await load()
  const result = await module.runSlowReader(server.connection, connectBridge, { openConnection, encodeFrame })
  expect(result.closed).toBe(true)
  expect(result.recovered).toBe(true)
  expect(result.queues.peakQueuedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
}, 10000)
