import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChildProcess } from 'node:child_process'

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn }))
import { launchIngress } from '../../src/runtime/ingress.js'

afterEach(() => { vi.useRealTimers(); spawn.mockReset() })

it('bounds failed Ingress startup cleanup to three seconds', async () => {
  vi.useFakeTimers()
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  }) as unknown as ChildProcess
  spawn.mockReturnValue(child)
  const controller = new AbortController()
  const reason = new Error('cancel ingress startup')
  let settled = false
  const launched = launchIngress('ingress', 'ingress-artifact', '127.0.0.1:0', {
    generationId: 'gen-a', gatewayArtifactId: 'gateway-a', nodeArtifactId: 'node-a', goRegistryId: 'registry-a',
    endpoint: 'http://127.0.0.1:3001', token: 'ingress-runtime-token',
  }, 'control-token', () => {}, controller.signal).catch(error => { settled = true; return error })
  controller.abort(reason)

  await vi.advanceTimersByTimeAsync(3000)
  const finishedWithinBudget = settled
  await vi.advanceTimersByTimeAsync(1000)
  expect(await launched).toBeInstanceOf(Error)
  expect(finishedWithinBudget).toBe(true)
})
