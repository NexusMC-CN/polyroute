import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildGateway, identifyGateway } from '../../src/index.js'
import { bridgeFixture } from '../support/bridge.js'

it('keeps operation registrations separate from public HTTP registry and enforces byte-handler signatures', async () => {
  const root = await bridgeFixture()
  const entry = { operation: 'pricing.quote', mode: 'json' as const, package: 'example.com/bridge/service/internal/pricing', function: 'QuoteJSON' }
  const without = await identifyGateway(root, [])
  const identity = await identifyGateway(root, [], { gateway: { bridge: { operations: [entry] } } })
  expect(identity.gatewayArtifactId).not.toBe(without.gatewayArtifactId)
  expect(identity.goRegistryId).toBe(without.goRegistryId)
  const before = await readFile(join(root, 'go.mod'), 'utf8')
  await expect(buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'invalid'),
    gateway: { bridge: { operations: [{ ...entry, function: 'Invalid' }] } },
  })).rejects.toThrow(/cannot use .*Invalid.* as func\(context.Context, \[\]byte\) \(\[\]byte, error\)/s)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(before)
  expect(await readdir(join(root, 'service/polyroute_generated/staging'))).toEqual([])
}, 120000)
