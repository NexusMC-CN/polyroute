import { expect, it } from 'vitest'
import { parseNodeStartup } from '../../src/index.js'

it('validates a bounded Node discovery readiness envelope with input identity', () => {
  const message = { type: 'polyroute:ready', generationId: 'input-generation', nodeArtifactId: 'input-node',
    endpoint: 'http://127.0.0.1:1234', catalog: { catalogVersion: 1, routes: [] } }
  expect(parseNodeStartup(message)).toEqual(message)
  for (const change of [{ generationId: '' }, { nodeArtifactId: 2 }, { endpoint: 'http://example.com:1234' },
    { type: 'polyroute:boot' }, { extra: 'unknown' }, { catalog: { routes: 'x'.repeat(1048576) } }]) {
    expect(() => parseNodeStartup({ ...message, ...change })).toThrow()
  }
})
