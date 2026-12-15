import { expect, it, vi } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { updateNodeBridgeConnection, waitForExit } from '../../src/runtime/supervisor.js'

it('observes a late handshake failure when its startup signal was already cancelled', async () => {
  const child = Object.assign(new EventEmitter(), {
    send(_message: unknown, callback: (error: Error) => void) { setImmediate(() => callback(new Error('late IPC failure'))) },
  }) as unknown as ChildProcess
  const gateway = { gatewayArtifactId: 'same-gateway' }
  const reason = new Error('cancel before waiting')
  await expect(updateNodeBridgeConnection({ process: child, gateway }, gateway, AbortSignal.abort(reason))).rejects.toBe(reason)
  await new Promise(resolve => setImmediate(resolve))
})

it('bounds a child stop attempt to three seconds when termination is ignored', async () => {
  vi.useFakeTimers()
  try {
    const child = { exitCode: null, signalCode: null, kill: vi.fn() } as unknown as ChildProcess
    let settled = false
    const stopped = waitForExit(child, new Promise<unknown>(() => {})).catch(error => {
      settled = true
      return error
    })

    await vi.advanceTimersByTimeAsync(3000)
    const finishedWithinBudget = settled
    await vi.advanceTimersByTimeAsync(1000)
    expect(await stopped).toBeInstanceOf(Error)
    expect(finishedWithinBudget).toBe(true)
    expect(child.kill).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})
