import { expect, it, vi } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { waitForExit } from '../../src/runtime/supervisor.js'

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
