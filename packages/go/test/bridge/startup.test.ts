import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { buildGateway, createGoHandlerKey } from '../../src/index.js'
import { connectIpcGoBridge } from '../../../node/src/bridge/ipc/client.js'
import { IPC_LIMITS, type IpcBridgeConnection } from '../../../shared/src/bridge/ipc/connection.js'
import { bridgeFixture, startBuiltGateway } from '../support/bridge.js'

const pkg = 'example.com/bridge/service/internal/pricing'
it('boots an actual private v2 instance with static JSON/bytes operations and distinct credentials', async ({ onTestFinished }) => {
  const root = await bridgeFixture()
  const built = await buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'gateway.exe'), gateway: { bridge: { operations: [
    { operation: 'pricing.quote', mode: 'json', package: pkg, function: 'QuoteJSON' },
    { operation: 'pricing.echo', mode: 'bytes', package: pkg, function: 'EchoBytes' },
    { operation: 'pricing.wait', mode: 'bytes', package: pkg, function: 'Wait' },
  ] } } })
  const start = (token: string) => startBuiltGateway(root, built, token)
  for (const token of ['control-token', 'node-token']) await expect(start(token)).rejects.toThrow(/distinct.*bridge token/)
  const first = await start('bridge-token-first')
  const second = await start('bridge-token-second')
  expect(first.startup.bridge).toEqual({ protocolVersion: 2, path: expect.any(String), ...IPC_LIMITS })
  expect(first.raw).not.toContain('bridge-token-first')
  expect(second.startup.bridge.path).not.toBe(first.startup.bridge.path)
  const connection = { ...first.startup.bridge, token: 'bridge-token-first', gatewayArtifactId: built.gatewayArtifactId }
  for (const token of ['control-token', 'node-token', 'wrong']) await expect(connectIpcGoBridge({ ...connection, token })).rejects.toThrow()
  await expect(connectIpcGoBridge({ ...connection, gatewayArtifactId: 'wrong-artifact' })).rejects.toThrow()
  const client = await connectIpcGoBridge(connection)
  onTestFinished(() => client.close())
  expect(await client.callJson('pricing.quote', {})).toBe('one')
  expect(await client.callBytes('pricing.echo', Uint8Array.of(0, 255, 7))).toEqual(Uint8Array.of(0, 255, 7))
  await expect(client.callBytes('pricing.wait', new Uint8Array(), { timeoutMs: 30 })).rejects.toMatchObject({ kind: 'timeout' })
  expect((await fetch('http://' + first.startup.publicAddress + '/pricing.quote')).status).toBe(404)
}, 120000)

it('builds and starts without IPC dependencies or a private listener when operations are empty', async ({ onTestFinished }) => {
  const root = await bridgeFixture(false)
  const built = await buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'no-bridge.exe'), gateway: { bridge: { operations: [] } } })
  const manifest = join(root, 'manifest.json')
  await writeFile(manifest, JSON.stringify({ manifestVersion: 1, generationId: 'empty', nodeArtifactId: 'node', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: [] }))
  const child = spawn(built.executablePath, ['--manifest', manifest, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-token', 'control', '--node-token', 'node'], { windowsHide: true })
  const done = once(child, 'close')
  onTestFinished(async () => { child.kill(); await done })
  const lines = createInterface({ input: child.stdout! })
  const [line] = await once(lines, 'line')
  expect(JSON.parse(line)).not.toHaveProperty('bridge')
}, 120000)

it('shares the original package instance between its public HTTP handler and private operation', async ({ onTestFinished }) => {
  const root = await bridgeFixture()
  await writeFile(join(root, 'service/internal/pricing/route.go'), [
    'package pricing', 'import ("context"; "net/http"; "encoding/json"; "sync/atomic")',
    'var counter atomic.Int64',
    'func GET(w http.ResponseWriter, r *http.Request) { json.NewEncoder(w).Encode(counter.Add(1)) }',
    'func Next(ctx context.Context, input []byte) ([]byte,error) { return json.Marshal(counter.Add(1)) }',
  ].join('\n'))
  const route = { id: 'public-counter', sourcePath: 'service/internal/pricing/route.go', path: '/counter', method: 'GET', handlerKey: createGoHandlerKey('public-counter', 'GET'), handlerExport: 'GET' }
  const built = await buildGateway({ projectRoot: root, routes: [route], outputPath: join(root, 'shared.exe'), gateway: { bridge: { operations: [
    { operation: 'counter.next', mode: 'json', package: pkg, function: 'Next' },
  ] } } })
  const manifest = join(root, 'manifest.json')
  await writeFile(manifest, JSON.stringify({ manifestVersion: 1, generationId: 'shared', nodeArtifactId: 'node', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: [{ ...route, runtime: 'go', language: 'go', source: route.sourcePath, sourcePath: undefined, handlerExport: undefined }] }))
  const child = spawn(built.executablePath, ['--manifest', manifest, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-token', 'control', '--node-token', 'node'], { windowsHide: true, env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: 'bridge-token' } })
  const done = once(child, 'close')
  onTestFinished(async () => { child.kill(); await done })
  const lines = createInterface({ input: child.stdout! })
  let diagnostic = ''; child.stderr!.on('data', chunk => { diagnostic += chunk })
  const [line] = await Promise.race([once(lines, 'line'), done.then(() => { throw new Error(diagnostic) })])
  const startup = JSON.parse(line)
  const client = await connectIpcGoBridge({ ...startup.bridge, token: 'bridge-token', gatewayArtifactId: built.gatewayArtifactId })
  onTestFinished(() => client.close())
  expect(await (await fetch('http://' + startup.publicAddress + '/counter')).json()).toBe(1)
  expect(await client.callJson('counter.next', {})).toBe(2)
}, 120000)
