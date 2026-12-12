import { expect, it } from 'vitest'
import { startRuntime } from '../../src/runtime/create.js'
import { generation, token } from '../support/fixture.js'

it('bounds standalone runtime shutdown while an SSE client keeps its response open', async () => {
  const fixture = await generation([{ id: 'plugin.events', path: '/events', method: 'GET', source: 'events', language: 'plugin', runtime: 'node', pluginName: 'events' }])
  const started = await startRuntime({ ...fixture.options, plugins: [{ name: 'events', plugin: async app => {
    app.get('/events', (_request, reply) => {
      reply.hijack()
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' })
      reply.raw.write('data: alive\n\n')
    })
  } }] })
  const controller = new AbortController()
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const response = await fetch(started.endpoint + '/events', { headers: { 'x-polyroute-node-token': token }, signal: controller.signal })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: alive\n\n')
    const closed = started.runtime.close().then(() => true)
    const inBudget = await Promise.race([closed, new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), 1_800) })])
    expect(inBudget, 'runtime.close() kept waiting for a long-lived SSE response').toBe(true)
    const ended = await reader.read().then(value => value.done, () => true)
    expect(ended).toBe(true)
  } finally {
    clearTimeout(deadline)
    controller.abort()
    await started.runtime.close()
    await fixture.cleanup()
  }
})
