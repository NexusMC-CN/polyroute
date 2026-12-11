import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, onTestFinished } from 'vitest'
import { buildGateway, identifyGateway } from '../../src/gateway/generate.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-middleware-build-'))
  await mkdir(join(root, 'service/internal/policy'), { recursive: true })
  await mkdir(join(root, 'internal/helper'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/middleware\n\ngo 1.26.0\n')
  await writeFile(join(root, 'internal/helper/value.go'), 'package helper\nconst Value = "one"\n')
  await writeFile(join(root, 'service/internal/policy/message.txt'), 'resource-one')
  await writeFile(join(root, 'service/internal/policy/policy.go'), [
    'package policy',
    'import ("net/http"; _ "embed"; "example.com/middleware/internal/helper")',
    '//go:embed message.txt',
    'var message string',
    'func Auth(next http.Handler) http.Handler { return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Header().Set("X-Policy", helper.Value + message); next.ServeHTTP(w,r) }) }',
    'func Audit(next http.Handler) http.Handler { return next }',
    'func Invalid(next string) string { return next }',
  ].join('\n'))
  return { root, gateway: { middleware: [{ package: 'example.com/middleware/service/internal/policy', function: 'Auth' }] } }
}

it('tracks middleware dependencies, embedded files and order without changing the Go route registry', async ({ onTestFinished }) => {
  const { root, gateway } = await fixture()
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const initial = await identifyGateway(root, [], { gateway })
  await writeFile(join(root, 'unrelated.ts'), 'export const value = 1')
  expect(await identifyGateway(root, [], { gateway })).toEqual(initial)
  await writeFile(join(root, 'internal/helper/value.go'), 'package helper\nconst Value = "two"\n')
  const helper = await identifyGateway(root, [], { gateway })
  expect(helper.gatewayArtifactId).not.toBe(initial.gatewayArtifactId)
  expect(helper.goRegistryId).toBe(initial.goRegistryId)
  await writeFile(join(root, 'service/internal/policy/message.txt'), 'resource-two')
  const resource = await identifyGateway(root, [], { gateway })
  expect(resource.gatewayArtifactId).not.toBe(helper.gatewayArtifactId)
  const pair = [gateway.middleware[0]!, { ...gateway.middleware[0]!, function: 'Audit' }]
  const forwards = await identifyGateway(root, [], { gateway: { middleware: pair } })
  const backwards = await identifyGateway(root, [], { gateway: { middleware: [...pair].reverse() } })
  expect(forwards.gatewayArtifactId).not.toBe(backwards.gatewayArtifactId)
  expect(backwards.goRegistryId).toBe(initial.goRegistryId)
}, 120_000)

it('builds middleware in its valid nested internal scope and rejects bad signatures without editing go.mod', async ({ onTestFinished }) => {
  const { root, gateway } = await fixture()
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const mod = await readFile(join(root, 'go.mod'), 'utf8')
  const outputPath = join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway')
  await expect(buildGateway({ projectRoot: root, routes: [], outputPath, gateway })).resolves.toHaveProperty('executablePath', outputPath)
  await expect(buildGateway({ projectRoot: root, routes: [], outputPath, gateway: { middleware: [{ ...gateway.middleware[0]!, function: 'Invalid' }] } })).rejects.toThrow()
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(mod)
  expect(await readdir(join(root, 'service/polyroute_generated/staging'))).toEqual([])
}, 120_000)

it('builds workspace middleware and fingerprints its actual dependency module without editing module files', async ({ onTestFinished }) => {
  const { root } = await fixture()
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await mkdir(join(root, 'workspacepolicy/policy'), { recursive: true })
  const mod = 'module example.com/workspacepolicy\n\ngo 1.26.0\n'
  const work = 'go 1.26.0\n\nuse (\n .\n ./workspacepolicy\n)\n'
  await writeFile(join(root, 'workspacepolicy/go.mod'), mod)
  await writeFile(join(root, 'go.work'), work)
  const source = join(root, 'workspacepolicy/policy/policy.go')
  await writeFile(source, 'package policy\nimport "net/http"\nfunc Apply(next http.Handler) http.Handler { return next }\n')
  const gateway = { middleware: [{ package: 'example.com/workspacepolicy/policy', function: 'Apply' }] }
  const first = await identifyGateway(root, [], { gateway })
  await writeFile(source, (await readFile(source, 'utf8')) + '\n// dependency edit\n')
  const second = await identifyGateway(root, [], { gateway })
  expect(second.gatewayArtifactId).not.toBe(first.gatewayArtifactId)
  expect(second.goRegistryId).toBe(first.goRegistryId)
  await buildGateway({ projectRoot: root, routes: [], gateway, outputPath: join(root, 'workspace-gateway') })
  expect(await readFile(join(root, 'go.work'), 'utf8')).toBe(work)
  expect(await readFile(join(root, 'workspacepolicy/go.mod'), 'utf8')).toBe(mod)
}, 120_000)

it('rejects a generated internal scope that crosses another owning module before staging', async ({ onTestFinished }) => {
  const { root, gateway } = await fixture()
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'service/go.mod'), 'module example.com/middleware/service\n\ngo 1.26.0\n')
  await writeFile(join(root, 'go.work'), 'go 1.26.0\nuse (\n .\n ./service\n)\n')
  await expect(identifyGateway(root, [], { gateway })).rejects.toThrow(/module|internal/i)
  await expect(readdir(join(root, 'service/polyroute_generated'))).rejects.toThrow()
}, 120_000)

it.each([undefined, '-mod=vendor'])('uses vendored middleware sources in automatic or explicit vendor mode (%s)', async goFlags => {
  const { root } = await fixture()
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  vi.stubEnv('GOPROXY', 'off')
  onTestFinished(() => vi.unstubAllEnvs())
  const mod = 'module example.com/middleware\n\ngo 1.26.0\n\nrequire example.com/vendorpolicy v1.0.0\n'
  await writeFile(join(root, 'go.mod'), mod)
  await mkdir(join(root, 'vendor/example.com/vendorpolicy/policy'), { recursive: true })
  await writeFile(join(root, 'vendor/modules.txt'), '# example.com/vendorpolicy v1.0.0\n## explicit; go 1.26.0\nexample.com/vendorpolicy/policy\n')
  const source = join(root, 'vendor/example.com/vendorpolicy/policy/policy.go')
  await writeFile(source, 'package policy\nimport "net/http"\nfunc Apply(next http.Handler) http.Handler { return next }\n')
  const gateway = { middleware: [{ package: 'example.com/vendorpolicy/policy', function: 'Apply' }] }
  const initial = await identifyGateway(root, [], { gateway, goFlags })
  await writeFile(source, (await readFile(source, 'utf8')) + '\n// vendored patch\n')
  const changed = await identifyGateway(root, [], { gateway, goFlags })
  expect(changed.gatewayArtifactId).not.toBe(initial.gatewayArtifactId)
  expect(changed.goRegistryId).toBe(initial.goRegistryId)
  await buildGateway({ projectRoot: root, gateway, goFlags, routes: [], outputPath: join(root, 'vendor-gateway') })
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(mod)
}, 120_000)
