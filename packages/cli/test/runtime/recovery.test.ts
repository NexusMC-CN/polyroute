import { expect, it } from 'vitest'
import { RecoveryCoordinator, recoveryBackoffMs } from '../../src/runtime/recovery.js'

it('allows exited processes to recover immediately', () => {
  const recovery = new RecoveryCoordinator()
  expect(recovery.observe('node', false, false, 1000)).toBe(true)
})

it('waits for three failed probes spanning five seconds for a live process', () => {
  const recovery = new RecoveryCoordinator()
  expect(recovery.observe('node', false, true, 1000)).toBe(false)
  expect(recovery.observe('node', false, true, 4000)).toBe(false)
  expect(recovery.observe('node', false, true, 6000)).toBe(true)
})

it('clears the consecutive health failure window after a successful probe', () => {
  const recovery = new RecoveryCoordinator()
  expect(recovery.observe('node', false, true, 1000)).toBe(false)
  expect(recovery.observe('node', false, true, 2000)).toBe(false)
  expect(recovery.observe('node', true, true, 3000)).toBe(false)
  expect(recovery.observe('node', false, true, 7000)).toBe(false)
  expect(recovery.observe('node', false, true, 8000)).toBe(false)
})

it('caps failed recovery delays at thirty seconds', () => {
  expect([1, 2, 3, 4, 5, 6, 7].map(recoveryBackoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
})

it('uses one failure window per component', () => {
  const recovery = new RecoveryCoordinator()
  recovery.observe('node', false, true, 1000)
  recovery.observe('node', false, true, 2000)
  expect(recovery.observe('gateway', false, true, 6000)).toBe(false)
  expect(recovery.observe('node', false, true, 6000)).toBe(true)
})

it('blocks publication during an unconfirmed transaction and clears it only on success', () => {
  const recovery = new RecoveryCoordinator()
  recovery.setPending('node', true)
  expect(recovery.blocksPublication()).toBe(true)
  recovery.succeeded('node')
  expect(recovery.blocksPublication()).toBe(false)
})

it('backs failed recovery attempts off without allowing an early retry', () => {
  const recovery = new RecoveryCoordinator()
  recovery.failed('gateway', 1000)
  expect(recovery.canAttempt('gateway', 1999)).toBe(false)
  expect(recovery.canAttempt('gateway', 2000)).toBe(true)
  recovery.failed('gateway', 2000)
  expect(recovery.canAttempt('gateway', 3999)).toBe(false)
  expect(recovery.canAttempt('gateway', 4000)).toBe(true)
  expect(recovery.blocksPublication()).toBe(true)
})
