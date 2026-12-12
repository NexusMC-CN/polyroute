import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { updateNodeBridgeConnection, type BridgeRebindNode, type BridgeRebindGateway } from '../../src/runtime/supervisor.js'

class FakeNodeProcess extends EventEmitter {
  sent: unknown
  send(message: unknown, callback?: (error: Error | null) => void) { this.sent = message; callback?.(null); return true }
}

const gateway = (name: string): BridgeRebindGateway => ({
  process: new FakeNodeProcess() as unknown as ChildProcess,
  publicAddress: '', controlAddress: '127.0.0.1:1234', gatewayArtifactId: name,
  bridge: undefined,
})

afterEach(() => vi.useRealTimers())

it('ignores stale bridge ACKs and updates the Node gateway only for the matching request', async () => {
  const process = new FakeNodeProcess()
  const oldGateway = gateway('old'), nextGateway = gateway('next')
  const node: BridgeRebindNode = { process: process as unknown as ChildProcess, gateway: oldGateway }
  const pending = updateNodeBridgeConnection(node, nextGateway)
  const request = process.sent as { requestId: string }
  let settled = false
  void pending.finally(() => { settled = true }).catch(() => {})

  process.emit('message', { type: 'polyroute:bridge-updated', requestId: 'stale', ok: true })
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(node.gateway).toBe(oldGateway)

  process.emit('message', { type: 'polyroute:bridge-updated', requestId: request.requestId, ok: true })
  await pending
  expect(node.gateway).toBe(nextGateway)
})

it('keeps the old gateway association when the bridge ACK never arrives', async () => {
  vi.useFakeTimers()
  const process = new FakeNodeProcess()
  const oldGateway = gateway('old'), nextGateway = gateway('next')
  const node: BridgeRebindNode = { process: process as unknown as ChildProcess, gateway: oldGateway }
  const pending = updateNodeBridgeConnection(node, nextGateway)
  process.emit('message', { type: 'polyroute:bridge-updated', requestId: 'stale', ok: true })

  const rejected = expect(pending).rejects.toThrow(/Node bridge reconnection did not become ready/)
  await vi.advanceTimersByTimeAsync(20_000)
  await rejected
  expect(node.gateway).toBe(oldGateway)
})
