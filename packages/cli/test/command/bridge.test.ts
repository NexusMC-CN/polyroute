import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import { rollbackCommand } from '../../dist/command/rollback.js'
import type { SupervisorStatus } from '../../src/runtime/supervisor.js'

it('calls Go during plugin initialization and preserves Node-only, Go, failure, recovery and rollback behavior', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-bridge-cli-'))
  let runtime: StartedRuntime | undefined
  const states: SupervisorStatus[] = []
  const diagnostics: string[] = []
  const nativeFetch=globalThis.fetch
  globalThis.fetch=async(...args)=>{try{return await nativeFetch(...args)}catch(error){diagnostics.push('Failed fetch '+String(args[0])+': '+String(error)+'; '+String((error as Error).cause));throw error}}
  try {
    await mkdir(join(root, 'src/routes'), { recursive: true })
    await mkdir(join(root, 'internal/pricing'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"type":"module","name":"bridge-app"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/bridgeapp\n\ngo 1.26.0\n\nrequire (\n github.com/Microsoft/go-winio v0.6.4\n golang.org/x/sys v0.49.0\n)\n')
    await cp(fileURLToPath(new URL('../../../../fixtures/bridge-ipc/go.sum', import.meta.url)), join(root, 'go.sum'))
    const source = (value: string) => 'package pricing\nimport ("context"; "encoding/json")\nfunc Quote(_ context.Context,_ []byte) ([]byte,error) { return json.Marshal(map[string]string{"go":"' + value + '"}) }\n'
    const pricing = join(root, 'internal/pricing/pricing.go')
    await writeFile(pricing, source('v1'))
    const plugin = (value: string) => 'export default async function(app) { const bridge = app.polyrouteGo; const initial = await bridge.callJson("pricing.quote",{}); app.get("/pluginquote",async()=>({...initial,node:"' + value + '"})); app.get("/livequote", async()=>bridge.callJson("pricing.quote",{})) }'
    await writeFile(join(root, 'plugin.mjs'), plugin('v1'))
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ gateway: { bridge: { operations: [
      { operation: 'pricing.quote', mode: 'json', package: 'example.com/bridgeapp/internal/pricing', function: 'Quote' },
    ] } }, plugins: [{ name: 'local', module: './plugin.mjs', routes: [
      { id: 'quote', path: '/pluginquote', methods: ['GET'] }, { id: 'live', path: '/livequote', methods: ['GET'] },
    ] }] }))
    runtime = await runApplication(root, { port: 0 }, true, status => states.push(status), message => diagnostics.push(message))
    const first = runtime.status()
    const request = async (path = '/pluginquote') => (await fetch('http://' + runtime!.status().publicAddress + path, { signal: AbortSignal.timeout(3000) })).json()
    expect(await request()).toEqual({ go: 'v1', node: 'v1' })
    await writeFile(join(root, 'plugin.mjs'), plugin('v2'))
    await vi.waitFor(() => expect(states.at(-1)!.nodePid).not.toBe(first.nodePid), { timeout: 30000, interval: 100 })
    const node = states.at(-1)!
    expect(node.gatewayPid).toBe(first.gatewayPid)
    expect(node.gatewayArtifactId).toBe(first.gatewayArtifactId)
    expect(await request()).toEqual({ go: 'v1', node: 'v2' })
    await writeFile(pricing, source('v2'))
    await vi.waitFor(() => expect(states.at(-1)!.gatewayArtifactId).not.toBe(node.gatewayArtifactId), { timeout: 30000, interval: 100 })
    const go = states.at(-1)!
    expect(go.goRegistryId).toBe(node.goRegistryId)
    expect(await request()).toEqual({ go: 'v2', node: 'v2' })
    await writeFile(pricing, source('v2') + '\nfunc broken(\n')
    await vi.waitFor(() => expect(diagnostics.join('\n')).toMatch(/syntax error|expected/), { timeout: 30000, interval: 100 })
    expect(JSON.parse(await readFile(join(root, '.polyroute/current.json'), 'utf8')).generationId).toBe(go.generationId)
    expect(await request()).toEqual({ go: 'v2', node: 'v2' })
    process.kill(go.gatewayPid)
    await vi.waitFor(() => expect(states.at(-1)!.gatewayPid).not.toBe(go.gatewayPid), { timeout: 30000, interval: 100 })
    expect(await request('/livequote')).toEqual({ go: 'v2' })
    await rollbackCommand(root, node.generationId)
    expect(runtime.status().generationId).toBe(node.generationId)
    expect(await request()).toEqual({ go: 'v1', node: 'v2' })
    expect(await request('/livequote')).toEqual({ go: 'v1' })
    expect(states.length).toBeGreaterThanOrEqual(5)
    expect(JSON.stringify(states)).not.toMatch(/bridge-token|POLYROUTE_BRIDGE_TOKEN|x-polyroute-bridge-token/)
  } catch (error) { throw new Error(diagnostics.join('\n') || 'Bridge CLI failed', { cause: error }) }
  finally { globalThis.fetch=nativeFetch;await runtime?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
}, 180000)
