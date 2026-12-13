import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { startRuntime } from '../../../node/src/index.js'
import { buildGateway, createGoHandlerKey, identifyGateway } from '../../src/gateway/generate.js'

const exec = promisify(execFile)
const fixture = fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url))

it('changes Gateway identity for Go inputs while retaining it for unrelated Node files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-id-'))
  try {
    await cp(fixture, root, { recursive: true })
    const id = 'go.users.by-id'
    const sourcePath = 'src/routes/users/[id]/route.go'
    const routes = [{ id, sourcePath, path: '/users/:id', method: 'GET', handlerKey: createGoHandlerKey(id, 'GET'), handlerExport: 'GET' }]
    const first = await identifyGateway(root, routes)
    const wildcardRoute = { ...routes[0]!, path: '/users/*', catchAllParam: 'path' }
    const wildcard = await identifyGateway(root, [wildcardRoute])
    const renamed = await identifyGateway(root, [{ ...wildcardRoute, catchAllParam: 'rest' }])
    expect(renamed.goRegistryId).not.toBe(wildcard.goRegistryId)
    expect(renamed.gatewayArtifactId).not.toBe(wildcard.gatewayArtifactId)
    expect(await identifyGateway(root, routes, { gateway: { maxRequestBodyBytes: 1048576, requestTimeoutMs: 30000 } })).toEqual(first)
    const limited = await identifyGateway(root, routes, { gateway: { maxRequestBodyBytes: 32, requestTimeoutMs: 200 } })
    expect(limited.gatewayArtifactId).not.toBe(first.gatewayArtifactId)
    expect(limited.goRegistryId).toBe(first.goRegistryId)
    await writeFile(join(root, 'src/routes/users/[id]/unrelated.ts'), 'export const value = 1\n')
    expect(await identifyGateway(root, routes)).toEqual(first)
    await appendFile(join(root, 'src/routes/users/[id]/assets/schema.json'), '\n')
    const afterEmbed = await identifyGateway(root, routes)
    expect(afterEmbed.goRegistryId).not.toBe(first.goRegistryId)
    await appendFile(join(root, 'workspace-label/label.go'), '\n// identity change\n')
    const afterDependency = await identifyGateway(root, routes)
    expect(afterDependency.goRegistryId).not.toBe(afterEmbed.goRegistryId)
    const afterToolchain = await identifyGateway(root, routes, { goToolchainVersion: 'go9.99.0' })
    expect(afterToolchain.goRegistryId).toBe(afterDependency.goRegistryId)
    expect(afterToolchain.gatewayArtifactId).not.toBe(afterDependency.gatewayArtifactId)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120_000)

it('builds one Gateway process that invokes a Go route and exposes decoded PathValue params', async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'polyroute-go-gateway-'))
  const root = join(temporaryRoot, 'app')
  try {
    await cp(fixture, root, { recursive: true })
    const { stdout: moduleOutput } = await exec('go', ['list', '-m', '-f', '{{.Path}}'], { cwd: root, env: { ...process.env, GOWORK: 'off' } })
    const modulePath = moduleOutput.trim()
    const manifestPath = '.polyroute/build/generation/manifest.json'
    const goRoute = { id: 'go.users.by-id', source: 'src/routes/users/[id]/route.go', sourcePath: 'src/routes/users/[id]/route.go', path: '/users/:id', method: 'GET', language: 'go' as const, runtime: 'go' as const, handlerKey: createGoHandlerKey('go.users.by-id', 'GET'), handlerExport: 'GET' }
    const identity = await identifyGateway(root, [goRoute])
    const manifest = {
      manifestVersion: 1,
      generationId: 'generation-test',
      gatewayArtifactId: identity.gatewayArtifactId,
      nodeArtifactId: 'node-test',
      goRegistryId: identity.goRegistryId,
      routes: [{ ...goRoute, sourcePath: undefined, handlerExport: undefined }],
    }
    await mkdir(join(root, '.polyroute', 'build', 'generation'), { recursive: true })
    await writeFile(join(root, manifestPath), JSON.stringify(manifest))
    const result = await buildGateway({
      projectRoot: root,
      outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway-bin'),
      routes: [goRoute],
      manifest,
      buildRoot: root,
    })
    const child = spawn(result.executablePath, [
      '--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0',
      '--control-addr', '127.0.0.1:0', '--control-token', 'test-control',
      '--node-endpoint', 'http://127.0.0.1:1', '--node-token', 'test-node',
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    const closed = once(child, 'close').catch(() => undefined)
    try {
      const [line] = await Promise.race([
        once(child.stdout, 'data'),
        closed.then(() => { throw new Error(`Gateway exited before reporting bound addresses: ${stderr}`) }),
      ]) as [Buffer]
      const startup = JSON.parse(line.toString().trim()) as { publicAddress: string; controlAddress: string }
      const response = await fetch(`http://${startup.publicAddress}/users/42`)
      const body = await response.text()
      expect(body).toContain('id=42')
      expect(body).toContain('platform=')
      expect((await fetch(`http://${startup.publicAddress}/readyz`)).status).toBe(200)
      const nodeToken = 'node-candidate-token'
      const candidateManifest = {
        ...manifest,
        generationId: 'generation-next',
        nodeArtifactId: 'node-next',
        routes: [
          manifest.routes[0],
          { id: 'ts.node-user', source: 'src/routes/node/[id]/route.ts', path: '/node/:id', method: 'GET', language: 'typescript', runtime: 'node', entry: 'node/handlers.mjs', exportName: 'handler' },
        ],
      }
      await mkdir(join(root, '.polyroute', 'build', 'candidate', 'node'), { recursive: true })
      await writeFile(join(root, '.polyroute', 'build', 'candidate', 'manifest.json'), JSON.stringify(candidateManifest))
      await writeFile(join(root, '.polyroute', 'build', 'candidate', 'node', 'handlers.mjs'), 'export function handler(request, reply) { return reply.send({ id: request.params.id }) }')
      const missingGoRoute = { ...candidateManifest, routes: candidateManifest.routes.filter((route) => route.runtime === 'node') }
      await writeFile(join(root, '.polyroute', 'build', 'candidate', 'node-only-manifest.json'), JSON.stringify(missingGoRoute))
      await expect(exec(result.executablePath, [
        '--manifest', '.polyroute/build/candidate/node-only-manifest.json', '--build-root', root,
        '--public-addr', '127.0.0.1:0', '--control-addr', '127.0.0.1:0',
        '--control-token', 'test-control', '--node-endpoint', 'http://127.0.0.1:1', '--node-token', nodeToken, '--check',
      ], { cwd: root })).rejects.toThrow()
      const checkCandidate = await exec(result.executablePath, [
        '--manifest', '.polyroute/build/candidate/manifest.json', '--build-root', root,
        '--public-addr', '127.0.0.1:0', '--control-addr', '127.0.0.1:0',
        '--control-token', 'test-control', '--node-endpoint', 'http://127.0.0.1:1', '--node-token', nodeToken, '--check',
      ], { cwd: root })
      expect(checkCandidate.stdout).toContain('generation-next')
      const node = await startRuntime({ manifestPath: join(root, '.polyroute', 'build', 'candidate', 'manifest.json'), expectedNodeArtifactId: 'node-next', token: nodeToken })
      const wrongReadinessManifest = { ...candidateManifest, generationId: 'wrong-node-generation' }
      await writeFile(join(root, '.polyroute', 'build', 'candidate', 'wrong-readiness-manifest.json'), JSON.stringify(wrongReadinessManifest))
      const wrongReadiness = await startRuntime({ manifestPath: join(root, '.polyroute', 'build', 'candidate', 'wrong-readiness-manifest.json'), expectedNodeArtifactId: 'node-next', token: 'mismatched-node-token' })
      try {
        const controlUrl = `http://${startup.controlAddress}/__polyroute/control/reload`
        expect((await fetch(`http://${startup.controlAddress}/__polyroute/ready`)).status).toBe(401)
        expect((await fetch(`http://${startup.controlAddress}/__polyroute/ready`, { headers: { 'x-polyroute-control-token': 'test-control' } })).status).toBe(200)
        const reload = {
          generationId: candidateManifest.generationId,
          gatewayArtifactId: candidateManifest.gatewayArtifactId,
          nodeArtifactId: candidateManifest.nodeArtifactId,
          goRegistryId: candidateManifest.goRegistryId,
          manifestPath: '.polyroute/build/candidate/manifest.json',
          nodeEndpoint: node.endpoint,
          nodeToken,
        }
        const wrongGeneration = await fetch(controlUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-polyroute-control-token': 'test-control' }, body: JSON.stringify({ ...reload, nodeEndpoint: wrongReadiness.endpoint, nodeToken: 'mismatched-node-token' }) })
        expect(wrongGeneration.status).toBe(502)
        expect((await (await fetch(`http://${startup.publicAddress}/users/43`)).text())).toContain('id=43')
        const denied = await fetch(controlUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-polyroute-control-token': 'wrong-token' }, body: JSON.stringify(reload) })
        expect(denied.status).toBe(401)
        const stillGo = await fetch(`http://${startup.publicAddress}/users/43`)
        expect((await stillGo.text())).toContain('id=43')
        const mismatched = await fetch(controlUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-polyroute-control-token': 'test-control' }, body: JSON.stringify({ ...reload, goRegistryId: 'wrong-registry' }) })
        expect(mismatched.status).toBe(409)
        const stillGoAfterMismatch = await fetch(`http://${startup.publicAddress}/users/44`)
        expect((await stillGoAfterMismatch.text())).toContain('id=44')
        await writeFile(join(temporaryRoot, 'outside-manifest.json'), JSON.stringify(candidateManifest))
        const outside = await fetch(controlUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-polyroute-control-token': 'test-control' }, body: JSON.stringify({ ...reload, manifestPath: '../outside-manifest.json' }) })
        expect(outside.status).toBe(400)
        const stillGoAfterPathRejection = await fetch(`http://${startup.publicAddress}/users/45`)
        expect((await stillGoAfterPathRejection.text())).toContain('id=45')
        const accepted = await fetch(controlUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-polyroute-control-token': 'test-control' }, body: JSON.stringify(reload) })
        expect(accepted.status, await accepted.clone().text()).toBe(200)
        const proxied = await fetch(`http://${startup.publicAddress}/node/42`, { headers: { 'x-polyroute-node-token': 'spoof', 'x-polyroute-route-id': 'forged' } })
        expect(proxied.status).toBe(200)
        expect(await proxied.json()).toEqual({ id: '42' })
        await node.runtime.close()
        const unavailable = await fetch(`http://${startup.publicAddress}/node/43`)
        expect(unavailable.status).toBe(503)
        expect((await fetch(`http://${startup.publicAddress}/readyz`)).status).toBe(503)
      } finally {
        await wrongReadiness.runtime.close()
        await node.runtime.close()
      }
    } finally {
      child.kill()
      await closed
    }
    const check = await exec(result.executablePath, [
      '--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0',
      '--control-addr', '127.0.0.1:0', '--control-token', 'test-control',
      '--node-endpoint', 'http://127.0.0.1:1', '--node-token', 'test-node', '--check',
    ], { cwd: root })
    expect(check.stdout).toContain('generation-test')
    expect(modulePath).toBe('fixture.example/mapping-app')
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120_000)
