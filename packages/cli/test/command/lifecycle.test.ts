import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'

it('closes application connections after failed candidates and normal shutdown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-lifecycle-'))
  let runtime: StartedRuntime | undefined
  const diagnostics: string[] = []
  try {
    await mkdir(join(root, 'data'))
    await writeFile(join(root, 'package.json'), '{"name":"lifecycle-app","type":"module"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/lifecycle\n\ngo 1.26.0\n')
    await writeFile(join(root, 'app.mjs'), [
      'import {createServer,connect} from "node:net"',
      'import {once} from "node:events"',
      'import {appendFile} from "node:fs/promises"',
      'import {join} from "node:path"',
      'export default async function(app,options){',
      ' const server=createServer(socket=>socket.on("data",data=>socket.write(data)))',
      ' server.listen(0,"127.0.0.1");await once(server,"listening")',
      ' const client=connect(server.address().port,"127.0.0.1");await once(client,"connect")',
      ' app.addHook("onClose",async()=>{client.destroy();await new Promise(resolve=>server.close(resolve));await appendFile(join(process.cwd(),"data/closed.log"),"closed"+String.fromCharCode(10))})',
      ' app.get("/echo",async()=>{const response=once(client,"data");client.write("ping");return (await response)[0].toString()})',
      ' app.get("/node-only",async()=>"node")',
      ' app.options("/explicit",async(_request,reply)=>reply.header("x-options-owner","node").code(202).send("explicit"))',
      ' if(options.failReady)app.addHook("onReady",async()=>{throw new Error("application-ready-failure")})',
      '}',
    ].join('\n'))
    const config = (failReady = false) => ({ routing: { filesystem: false }, nodeSnapshot: { exclude: ['data'] }, plugins: [{ name: 'application', module: './app.mjs', options: { failReady } }] })
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify(config()))
    await buildCommand(root)
    runtime = await runApplication(root, { port: 0 }, true, () => {}, message => diagnostics.push(message))
    const base = 'http://' + runtime.status().publicAddress
    expect(await (await fetch(base + '/echo')).text()).toBe('ping')
    const explicit = await fetch(base + '/explicit', { method: 'OPTIONS' })
    expect(explicit.status).toBe(202)
    expect(explicit.headers.get('x-options-owner')).toBe('node')
    const automatic = await fetch(base + '/node-only', { method: 'OPTIONS' })
    expect(automatic.status).toBe(204)
    expect(automatic.headers.get('allow')?.split(', ')).toEqual(['GET', 'HEAD', 'OPTIONS'])
    expect((await fetch(base + '/missing', { method: 'OPTIONS' })).status).toBe(404)
    const count = async () => (await readFile(join(root, 'data/closed.log'), 'utf8')).split('\n').filter(Boolean).length
    const before = await count()
    const active = runtime.status().generationId
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify(config(true)))
    await vi.waitFor(() => expect(diagnostics.join('\n')).toContain('application-ready-failure'), { timeout: 30000, interval: 100 })
    await vi.waitFor(async () => expect(await count()).toBeGreaterThan(before), { timeout: 5000, interval: 50 })
    expect(runtime.status().generationId).toBe(active)
    expect(await (await fetch(base + '/echo')).text()).toBe('ping')
    await runtime.close(); runtime = undefined
    expect(await count()).toBeGreaterThan(before + 1)
  } finally {
    await runtime?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120000)
