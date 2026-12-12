import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildGateway, identifyGateway } from '../../src/index.js'

it('fingerprints bridge dependencies and embeds without altering public Go registry identity', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-bridge-identity-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await mkdir(join(root, 'internal/pricing'), { recursive: true })
  const mod = 'module example.com/bridge\n\ngo 1.26.0\n'
  await writeFile(join(root, 'go.mod'), mod)
  await writeFile(join(root, 'internal/pricing/value.txt'), 'one')
  await writeFile(join(root, 'internal/pricing/pricing.go'), [
    'package pricing', 'import ("net/http"; _ "embed")', '//go:embed value.txt', 'var value string',
    'func Quote(w http.ResponseWriter,r *http.Request) { w.Write([]byte(value)) }',
    'func Invalid(value string) string { return value }',
  ].join('\n'))
  const bridge = { routes: [{ method: 'GET', path: '/quote', package: 'example.com/bridge/internal/pricing', function: 'Quote' }] }
  const first = await identifyGateway(root, [], { gateway: { bridge } })
  await writeFile(join(root, 'node.ts'), 'export const x = 2')
  expect(await identifyGateway(root, [], { gateway: { bridge } })).toEqual(first)
  await writeFile(join(root, 'internal/pricing/value.txt'), 'two')
  const second = await identifyGateway(root, [], { gateway: { bridge } })
  expect(second.gatewayArtifactId).not.toBe(first.gatewayArtifactId)
  expect(second.goRegistryId).toBe(first.goRegistryId)
  await expect(buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'bad-gateway'),
    gateway: { bridge: { routes: [{ ...bridge.routes[0]!, function: 'Invalid' }] } },
  })).rejects.toThrow(/Invalid|HandlerFunc/)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(mod)
  expect(await readdir(join(root, 'polyroute_generated/staging'))).toEqual([])
}, 120000)
