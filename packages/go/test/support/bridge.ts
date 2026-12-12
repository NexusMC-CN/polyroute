import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished } from 'vitest'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import type { BuiltGateway } from '../../src/index.js'
import type { IpcBridgeConnection } from '../../../shared/src/bridge/ipc/connection.js'

const production = fileURLToPath(new URL('../poc/bridge/production/', import.meta.url))
export async function bridgeFixture(dependencies = true) {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-operation-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  await mkdir(join(root, 'service/internal/pricing'), { recursive: true })
  const mod = dependencies
    ? (await readFile(join(production, 'go.mod'), 'utf8')).replace('example.com/ipcproduction', 'example.com/bridge')
    : 'module example.com/bridge\n\ngo 1.26.0\n'
  await writeFile(join(root, 'go.mod'), mod)
  if (dependencies) await copyFile(join(production, 'go.sum'), join(root, 'go.sum'))
  await writeFile(join(root, 'service/internal/pricing/value.txt'), 'one')
  await writeFile(join(root, 'service/internal/pricing/pricing.go'), [
    'package pricing', 'import ("context"; "encoding/json"; _ "embed")', '//go:embed value.txt', 'var value string',
    'func QuoteJSON(ctx context.Context, input []byte) ([]byte,error) { return json.Marshal(value) }',
    'func EchoBytes(ctx context.Context, input []byte) ([]byte,error) { return input,nil }',
    'func Wait(ctx context.Context, input []byte) ([]byte,error) { <-ctx.Done(); return nil,ctx.Err() }',
    'func Invalid(value string) string { return value }',
  ].join('\n'))
  return root
}

export async function startBuiltGateway(root: string, built: BuiltGateway, token: string, bootstrap = false) {
  const manifest = join(root, 'manifest.json')
  await writeFile(manifest, JSON.stringify({ manifestVersion: 1, generationId: 'bridge-test', nodeArtifactId: 'node-test', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: [] }))
  const child = spawn(built.executablePath, ['--manifest', manifest, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-token', 'control-token', '--node-token', 'node-token', ...(bootstrap ? ['--bootstrap'] : [])],
    { cwd: root, windowsHide: true, env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] })
  const done = once(child, 'close')
  onTestFinished(async () => { child.kill(); await done })
  let stderr = ''; child.stderr!.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout! })
  const line = await Promise.race([once(lines, 'line').then(([value]) => value as string), done.then(() => { throw new Error(stderr) })])
  const startup = JSON.parse(line) as { publicAddress: string; controlAddress: string; bridge: Omit<IpcBridgeConnection, 'token' | 'gatewayArtifactId'> }
  return { startup, child, done, raw: line }
}
