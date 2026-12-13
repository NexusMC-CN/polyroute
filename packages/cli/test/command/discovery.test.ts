import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import { rollbackCommand } from '../../dist/command/rollback.js'
import type { SupervisorStatus } from '../../src/runtime/supervisor.js'

it('freezes generated routes and lazy resources, rejects drift and collisions, and preserves Node-only rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-discovery-'))
  let runtime: StartedRuntime | undefined
  const diagnostics: string[] = []
  const states: SupervisorStatus[] = []
  const previousEnv = process.env.POLYROUTE_DISCOVERY_TEST_PATH
  try {
    await mkdir(join(root, 'src/routes/shadow/[id]'), { recursive: true })
    await mkdir(join(root, 'assets'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"discovery-app","type":"module"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/discovery\n\ngo 1.26.0\n')
    await writeFile(join(root, 'src/routes/shadow/[id]/route.go'), 'package shadow\nimport "net/http"\nfunc GET(w http.ResponseWriter,r *http.Request) { w.Write([]byte("go")) }\n')
    await writeFile(join(root, 'assets/value.txt'), 'one')
    const plugin = [
      'import {readFile,appendFile,writeFile} from "node:fs/promises"',
      'import {join} from "node:path"',
      'export default async function(app,options) {',
      ' const path=join(options.root,"value.txt")',
      ' if(options.mutate) await writeFile(path,"mutated")',
      ' app.addHook("onClose",async()=>appendFile(join(process.cwd(),"closed.log"),"closed\\n"))',
      ' app.get(process.env.POLYROUTE_DISCOVERY_TEST_PATH ?? "/generated",async()=>readFile(path,"utf8"))',
      '}',
    ].join('\n')
    await writeFile(join(root, 'plugin.mjs'), plugin)
    const config = (mutate = false) => ({ nodeSnapshot: { exclude: ['*.log'] }, plugins: [{ name: 'native', module: './plugin.mjs', options: { root: 'assets', mutate }, includes: { root: 'assets' } }] })
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify(config()))
    const initial = await buildCommand(root, { onDiagnostic: message => diagnostics.push(message) })
    const directory = join(root, '.polyroute/builds', initial.generationId)
    const frozen = await readFile(join(directory, 'node/catalog.json'), 'utf8')
    expect(JSON.parse(frozen).routes).toEqual(expect.arrayContaining([{ method: 'GET', path: '/generated' }, { method: 'HEAD', path: '/generated' }]))
    runtime = await runApplication(root, { port: 0 }, false, status => states.push(status), message => diagnostics.push(message))
    const request = async () => (await fetch('http://' + runtime!.status().publicAddress + '/generated', { signal: AbortSignal.timeout(3000) })).text()
    expect(await request()).toBe('one')
    await runtime.close(); runtime = undefined
    process.env.POLYROUTE_DISCOVERY_TEST_PATH = '/changed-by-environment'
    await expect(runApplication(root, { port: 0 }, false, () => {}, message => diagnostics.push(message))).rejects.toThrow()
    delete process.env.POLYROUTE_DISCOVERY_TEST_PATH
    runtime = await runApplication(root, { port: 0 }, true, status => states.push(status), message => diagnostics.push(message))
    const first = runtime.status()
    await writeFile(join(root, 'assets/value.txt'), 'two')
    await vi.waitFor(() => expect(states.at(-1)!.generationId).not.toBe(first.generationId), { timeout: 30000, interval: 100 })
    expect(runtime.status().gatewayPid).toBe(first.gatewayPid)
    expect(await request()).toBe('two')
    expect(await readFile(join(directory, 'node/catalog.json'), 'utf8')).toBe(frozen)
    await rollbackCommand(root, initial.generationId)
    expect(await request()).toBe('one')
    await writeFile(join(root, 'plugin.mjs'), plugin.replace(' const path=', ' app.get("/shadow/me",async()=>"collision"); const path='))
    await vi.waitFor(() => expect(diagnostics.join('\n')).toMatch(/collision/), { timeout: 30000, interval: 100 })
    expect(runtime.status().generationId).toBe(initial.generationId)
    expect(await request()).toBe('one')
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify(config(true)))
    await vi.waitFor(() => expect(diagnostics.join('\n')).toMatch(/snapshot|inputs changed/), { timeout: 30000, interval: 100 })
    expect(runtime.status().generationId).toBe(initial.generationId)
    expect(await request()).toBe('one')
    expect(await readFile(join(root, 'closed.log'), 'utf8')).toContain('closed')
  } catch (error) { throw new Error(diagnostics.join('\n') || 'Discovery CLI failed', { cause: error }) }
  finally {
    if (previousEnv === undefined) delete process.env.POLYROUTE_DISCOVERY_TEST_PATH
    else process.env.POLYROUTE_DISCOVERY_TEST_PATH = previousEnv
    await runtime?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 180000)
