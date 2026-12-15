import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { expect, it, vi } from 'vitest'
const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn }))
import { launchIngress } from '../../src/runtime/ingress.js'

it.each([{ trustedProxies: [] }, { trustedProxies: ['127.0.0.1/32', '::1/128'] }])('passes the exact startup trust policy to Ingress: %j', async ({ trustedProxies }) => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }) as unknown as ChildProcess
  spawn.mockReturnValue(child)
  const target = { generationId: 'gen-a', gatewayArtifactId: 'go-a', nodeArtifactId: 'node-a', goRegistryId: 'registry-a', endpoint: 'http://127.0.0.1:3001', token: 'runtime-secret' }
  const launched = launchIngress('ingress', 'entry-a', '127.0.0.1:3000', target, 'control-secret', () => {}, undefined, trustedProxies)
  const { endpoint: _endpoint, token: _token, ...identity } = target
  child.stdout!.emit('data', Buffer.from(JSON.stringify({ ...identity, publicAddress: '127.0.0.1:3000', controlAddress: '127.0.0.1:3002' }) + '\n'))
  await launched
  expect(JSON.parse(spawn.mock.calls.at(-1)![2].env.POLYROUTE_TRUSTED_PROXIES)).toEqual(trustedProxies)
})
