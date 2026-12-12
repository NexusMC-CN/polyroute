import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { resolveGatewayOptions, buildGateway, identifyGateway } from '../../src/index.js'
import { bridgeFixture } from '../support/bridge.js'

const operation = { operation: 'pricing.quote', mode: 'json' as const, package: 'example.com/bridge/service/internal/pricing', function: 'QuoteJSON' }
const bridge = { operations: [operation] }
const exec = promisify(execFile)
async function moduleMetadata(root: string) {
  return Promise.all(['go.mod', 'go.sum', 'go.work', 'go.work.sum'].map(name => readFile(join(root, name), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '<absent>'
    throw error
  })))
}
it('accepts explicit named JSON/bytes operations with no HTTP settings', () => {
  expect(resolveGatewayOptions({ bridge }).bridge).toEqual(bridge)
})
it.each([
  [{ routes: [] }, /gateway\.bridge\.routes.*operations/i],
  [{ ...bridge, maxRequestBodyBytes: 1 }, /gateway\.bridge\.maxRequestBodyBytes.*1 MiB/i],
  [{ ...bridge, maxResponseBodyBytes: 1 }, /gateway\.bridge\.maxResponseBodyBytes.*1 MiB/i],
  [{ ...bridge, requestTimeoutMs: 100 }, /gateway\.bridge\.requestTimeoutMs.*call/i],
  [{ ...bridge, extra: true }, /gateway\.bridge\.extra/i],
  [{ operations: [operation, operation] }, /duplicate.*pricing\.quote/i],
  [{ operations: [{ ...operation, operation: 'Pricing/quote' }] }, /operation/i],
  [{ operations: [{ ...operation, mode: 'http' }] }, /mode/i],
  [{ operations: [{ ...operation, function: 'quote' }] }, /exported/i],
  [{ operations: [{ ...operation, extra: true }] }, /unknown.*extra/i],
])('rejects invalid or legacy bridge config: %j', (input, error) => {
  expect(() => resolveGatewayOptions({ bridge: input })).toThrow(error)
})

it('fingerprints complete operation inputs while retaining the public registry and Node-only identity', async () => {
  const root = await bridgeFixture()
  const first = await identifyGateway(root, [], { gateway: { bridge } })
  await writeFile(join(root, 'node.ts'), 'export const value = 2')
  expect(await identifyGateway(root, [], { gateway: { bridge } })).toEqual(first)
  await writeFile(join(root, 'service/internal/pricing/value.txt'), 'two')
  const second = await identifyGateway(root, [], { gateway: { bridge } })
  expect(second.gatewayArtifactId).not.toBe(first.gatewayArtifactId)
  expect(second.goRegistryId).toBe(first.goRegistryId)
  const mod = await readFile(join(root, 'go.mod'), 'utf8')
  await expect(buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'invalid.exe'),
    gateway: { bridge: { operations: [{ ...operation, function: 'Invalid' }] } },
  })).rejects.toThrow(/Invalid|context.Context|func/)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(mod)
  expect(await readdir(join(root, 'service/polyroute_generated/staging'))).toEqual([])
}, 120000)

it.runIf(process.platform === 'win32')('diagnoses missing Windows transport dependencies before writing staging or module files', async () => {
  const root = await bridgeFixture(false)
  const before = await readFile(join(root, 'go.mod'), 'utf8')
  await expect(identifyGateway(root, [], { gateway: { bridge } })).rejects.toThrow(/go-winio@v0\.6\.4.*golang.org\/x\/sys@v0\.49\.0/s)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(before)
  await expect(readdir(join(root, 'service/polyroute_generated'))).rejects.toThrow()
}, 120000)

it.each(['readonly', 'workspace', 'vendor'] as const)('builds compiled operations in %s mode without changing any module metadata', async mode => {
  const root = await bridgeFixture()
  if (mode === 'workspace') await writeFile(join(root, 'go.work'), 'go 1.26.0\nuse .\n')
  if (mode === 'vendor') {
    // Explicit fixture preparation is outside the production build operation.
    await mkdir(join(root, 'ipcdeps'))
    await writeFile(join(root, 'ipcdeps/deps_windows.go'), 'package ipcdeps\nimport (_ "github.com/Microsoft/go-winio"; _ "golang.org/x/sys/windows")\n')
    await exec('go', ['mod', 'vendor'], { cwd: root, env: { ...process.env, GOTOOLCHAIN: 'local', GOWORK: 'off' }, windowsHide: true })
  }
  const before = await moduleMetadata(root)
  await buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'gateway.exe'), gateway: { bridge } })
  expect(await moduleMetadata(root)).toEqual(before)
}, 120000)

it.runIf(process.platform === 'win32').each(['readonly', 'workspace', 'vendor'] as const)('rejects missing IPC dependencies in %s mode with exact guidance and no writes', async mode => {
  const root = await bridgeFixture(false)
  if (mode === 'workspace') await writeFile(join(root, 'go.work'), 'go 1.26.0\nuse .\n')
  if (mode === 'vendor') await mkdir(join(root, 'vendor'))
  const before = await moduleMetadata(root)
  await expect(buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'gateway.exe'), gateway: { bridge } })).rejects.toThrow(/go get github.com\/Microsoft\/go-winio@v0\.6\.4 golang.org\/x\/sys@v0\.49\.0/)
  expect(await moduleMetadata(root)).toEqual(before)
  await expect(readdir(join(root, 'service/polyroute_generated'))).rejects.toThrow()
}, 120000)

it.runIf(process.platform === 'win32')('rejects a low module directive explicitly without upgrading it', async () => {
  const root = await bridgeFixture()
  await writeFile(join(root, 'go.mod'), (await readFile(join(root, 'go.mod'), 'utf8')).replace('go 1.26.0', 'go 1.25.0'))
  const before = await moduleMetadata(root)
  await expect(identifyGateway(root, [], { gateway: { bridge } })).rejects.toThrow(/go.mod.*1.26.0.*module 1.25.0/)
  expect(await moduleMetadata(root)).toEqual(before)
}, 120000)

it('rejects an operation internal package outside the selected owning module before staging', async () => {
  const root = await bridgeFixture()
  const before = await moduleMetadata(root)
  await expect(identifyGateway(root, [], { gateway: { bridge: { operations: [{ ...operation, package: 'example.org/other/internal/pricing' }] } } })).rejects.toThrow(/internal visibility/)
  expect(await moduleMetadata(root)).toEqual(before)
  await expect(readdir(join(root, 'polyroute_generated'))).rejects.toThrow()
}, 120000)

it.runIf(process.platform === 'win32')('does not create workspace sums when dependency checksums are missing', async () => {
  const root = await bridgeFixture()
  await writeFile(join(root, 'go.work'), 'go 1.26.0\nuse .\n')
  await rm(join(root, 'go.sum'))
  const before = await moduleMetadata(root)
  await identifyGateway(root, [], { gateway: { bridge } }).catch(() => undefined)
  expect(await moduleMetadata(root)).toEqual(before)
}, 120000)

it('preserves relative workspace replacements while isolating workspace sums', async () => {
  const root = await bridgeFixture()
  await mkdir(join(root, 'helper'))
  await writeFile(join(root, 'helper/go.mod'), 'module example.com/helper\n\ngo 1.26.0\n')
  await writeFile(join(root, 'helper/helper.go'), 'package helper\nconst Value = "one"\n')
  await writeFile(join(root, 'go.mod'), (await readFile(join(root, 'go.mod'), 'utf8')) + '\nrequire example.com/helper v1.0.0\n')
  await writeFile(join(root, 'go.work'), 'go 1.26.0\nuse .\nreplace example.com/helper v1.0.0 => ./helper\n')
  const source = join(root, 'service/internal/pricing/pricing.go')
  await writeFile(source, (await readFile(source, 'utf8')).replace('import (', 'import ("example.com/helper"; ').replace('json.Marshal(value)', 'json.Marshal(value + helper.Value)'))
  const before = await moduleMetadata(root)
  const first = await identifyGateway(root, [], { gateway: { bridge } })
  await buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'gateway.exe'), gateway: { bridge } })
  expect(await moduleMetadata(root)).toEqual(before)
  await writeFile(join(root, 'helper/helper.go'), 'package helper\nconst Value = "two"\n')
  expect((await identifyGateway(root, [], { gateway: { bridge } })).gatewayArtifactId).not.toBe(first.gatewayArtifactId)
}, 120000)
