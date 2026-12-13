import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'

it('publishes a later Node edit that arrives while the previous Node generation drains', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-node-edits-'))
  let runtime: StartedRuntime | undefined
  const diagnostics: string[] = []
  try {
    await mkdir(join(root, 'data'))
    await writeFile(join(root, 'package.json'), '{"name":"edits-app","type":"module"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/edits\n\ngo 1.26.0\n')
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ routing: { filesystem: false }, nodeSnapshot: { exclude: ['data'] }, plugins: [{ name: 'app', module: './app.mjs' }] }))
    const app = (value: string) => [
      'import {readFile,writeFile,access} from "node:fs/promises"',
      'import {join} from "node:path"',
      'export default async function(app){',
      ' app.get("/value",async()=>"' + value + '")',
      ' app.addHook("onClose",async()=>{',
      '  const file=name=>join(process.cwd(),"data",name)',
      '  if(await readFile(file("hold-close.pid"),"utf8").catch(()=>"")!==String(process.pid))return',
      '  await writeFile(file("close-entered"),"yes")',
      '  while(!await access(file("close-release")).then(()=>true,()=>false))await new Promise(resolve=>setTimeout(resolve,5))',
      ' })',
      '}',
    ].join('\n')
    await writeFile(join(root, 'app.mjs'), app('a'))
    await buildCommand(root)
    runtime = await runApplication(root, { port: 0 }, true, () => {}, message => diagnostics.push(message))
    const initial = runtime.status()
    const base = 'http://' + initial.publicAddress
    await writeFile(join(root, 'data/hold-close.pid'), String(initial.nodePid))
    await writeFile(join(root, 'app.mjs'), app('b'))
    await vi.waitFor(async () => expect(await (await fetch(base + '/value')).text()).toBe('b'), { timeout: 30000 })
    await vi.waitFor(async () => expect(await readFile(join(root, 'data/close-entered'), 'utf8')).toBe('yes'), { timeout: 2000 })
    await writeFile(join(root, 'app.mjs'), app('c'))
    await writeFile(join(root, 'data/close-release'), 'yes')
    await vi.waitFor(async () => expect(await (await fetch(base + '/value')).text(), diagnostics.join('\n')).toBe('c'), { timeout: 15000 })
    expect(runtime.status().gatewayPid).toBe(initial.gatewayPid)
    expect(runtime.status().ingressPid).toBe(initial.ingressPid)
    expect(diagnostics).toEqual([])
  } finally {
    await writeFile(join(root, 'data/close-release'), 'yes').catch(() => undefined)
    await runtime?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 120000)
