import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import { buildGateway, createGoHandlerKey, identifyGateway, type GatewayOptions } from '@nexusmc-cn/polyroute-go'
import { runCli } from '../../src/command/run.js'
import { initCommand } from '../../src/command/init.js'

async function install(root: string, ...modules: string[]) {
  const diagnostics: string[] = []
  const before = process.exitCode
  process.exitCode = undefined
  try {
    await runCli(['go', 'get', ...modules], { cwd: root, stdout: value => diagnostics.push(value), stderr: value => diagnostics.push(value) })
    expect(process.exitCode ?? 0, diagnostics.join('\n')).toBe(0)
  } finally {
    process.exitCode = before
  }
}

async function metadata(root: string) {
  return Promise.all(['go.mod', 'go.sum', 'go.work', 'go.work.sum'].map(name => readFile(join(root, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '<absent>'
    throw error
  })))
}

async function serveDependencyRoute(root: string, expected: string, gateway?: GatewayOptions) {
  const route = {
    id: 'dependency.installed', sourcePath: 'src/routes/installed/route.go', source: 'src/routes/installed/route.go',
    method: 'GET', path: '/installed', language: 'go' as const, runtime: 'go' as const,
    handlerKey: createGoHandlerKey('dependency.installed', 'GET'), handlerExport: 'GET',
  }
  const before = await metadata(root)
  const identity = await identifyGateway(root, [route], { gateway })
  const manifest = { manifestVersion: 1, generationId: 'dependency-generation', nodeArtifactId: 'dependency-node', ...identity, routes: [{ ...route, sourcePath: undefined, handlerExport: undefined }] }
  const manifestPath = '.polyroute/build/generation/manifest.json'
  await mkdir(join(root, '.polyroute/build/generation'), { recursive: true })
  await writeFile(join(root, manifestPath), JSON.stringify(manifest))
  const result = await buildGateway({ projectRoot: root, routes: [route], gateway, manifest, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway') })
  const child = spawn(result.executablePath, [
    '--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0',
    '--control-addr', '127.0.0.1:0', '--control-token', 'dependency-control',
    '--node-endpoint', 'http://127.0.0.1:1', '--node-token', 'dependency-node',
  ], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: 'dependency-bridge-instance' } })
  let diagnostics = ''
  child.stderr.on('data', chunk => { diagnostics += String(chunk) })
  const closed = once(child, 'close').catch(() => undefined)
  const lines = createInterface({ input: child.stdout })
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(15_000) }),
      closed.then(() => { throw new Error('Dependency Gateway exited: ' + diagnostics) }),
    ]) as [string]
    const startup = JSON.parse(line) as { publicAddress: string }
    const response = await fetch('http://' + startup.publicAddress + '/installed', { signal: AbortSignal.timeout(5_000) })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(expected)
    expect(await metadata(root)).toEqual(before)
  } finally {
    lines.close()
    child.kill()
    await closed
  }
}

it('compiles and serves a Go route using a dependency installed by the CLI without later metadata writes', { timeout: 120_000 }, async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-dependency-route-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await mkdir(join(root, 'dependency'))
  await mkdir(join(root, 'src/routes/installed'), { recursive: true })
  await writeFile(join(root, 'go.mod'), 'module example.com/app\n\ngo 1.26.0\n\nreplace example.com/dependency => ./dependency\n')
  await writeFile(join(root, 'dependency/go.mod'), 'module example.com/dependency\n\ngo 1.26.0\n')
  await writeFile(join(root, 'dependency/value.go'), 'package dependency\nconst Value = "installed-third-party"\n')
  await writeFile(join(root, 'src/routes/installed/route.go'), 'package installed\nimport ("net/http"; "example.com/dependency")\nfunc GET(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(dependency.Value)) }\n')

  await install(root, 'example.com/dependency@v1.2.3')
  await serveDependencyRoute(root, 'installed-third-party')
})

it.skipIf(process.env.POLYROUTE_GO_DEPENDENCY_NETWORK !== '1')('installs pinned uuid and serves an IPC-enabled Gateway using it through a Go route', { timeout: 180_000 }, async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-dependency-network-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await initCommand(root)
  await mkdir(join(root, 'src/routes/installed'), { recursive: true })
  await mkdir(join(root, 'internal/dependency'), { recursive: true })
  await writeFile(join(root, 'src/routes/installed/route.go'), 'package installed\nimport ("net/http"; "github.com/google/uuid")\nfunc GET(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(uuid.MustParse("f47ac10b-58cc-4372-a567-0e02b2c3d479").String())) }\n')
  await writeFile(join(root, 'internal/dependency/bridge.go'), 'package dependency\nimport "context"\nfunc Echo(_ context.Context, input []byte) ([]byte,error) { return input,nil }\n')

  await install(root, 'github.com/google/uuid@v1.6.0')
  expect(await readFile(join(root, 'go.sum'), 'utf8')).toContain('github.com/google/uuid v1.6.0 h1:')
  await serveDependencyRoute(root, 'f47ac10b-58cc-4372-a567-0e02b2c3d479', { bridge: { operations: [
    { operation: 'dependency.echo', mode: 'bytes', package: 'example.com/my-app/internal/dependency', function: 'Echo' },
  ] } })
})
