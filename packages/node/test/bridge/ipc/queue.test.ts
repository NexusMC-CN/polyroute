import { expect, it } from 'vitest'
import { IpcQueue, IpcWriterBudget } from '../../../src/bridge/ipc/queue.js'
it('keeps 256 waiting calls separate from 64 wire calls', () => {
  const queue = new IpcQueue<number>()
  for (let id = 0; id < 64; id++) { expect(queue.enqueue(id, 1)).toBe(true); expect(queue.take()).toBe(id) }
  for (let id = 64; id < 320; id++) expect(queue.enqueue(id, 1)).toBe(true)
  expect(queue.enqueue(320, 1)).toBe(false)
  expect(queue.take()).toBeUndefined()
  expect(queue.cancelQueued(0)).toBe(false)
  queue.complete(0); queue.complete(0)
  expect(queue.take()).toBe(64)
  expect(queue.take()).toBeUndefined()
  expect(queue.cancelQueued(65)).toBe(true)
  expect(queue.enqueue(320, 1)).toBe(true)
})
it('holds payload credit independently of writer callbacks until terminal', () => {
  const queue = new IpcQueue<number>(), writer = new IpcWriterBudget()
  expect(queue.enqueue(1, 8 * 1024 * 1024)).toBe(true)
  expect(queue.take()).toBe(1)
  const release = writer.reserve(8 * 1024 * 1024)!
  expect(writer.reserve(1)).toBeUndefined()
  release(); release()
  expect(queue.enqueue(2, 1)).toBe(false)
  expect(queue.cancelQueued(1)).toBe(false)
  queue.complete(1); queue.complete(1)
  expect(queue.enqueue(2, 8 * 1024 * 1024)).toBe(true)
  expect(queue.availableBytes).toBe(0)
  queue.clear()
  expect(queue.availableBytes).toBe(8 * 1024 * 1024)
})
