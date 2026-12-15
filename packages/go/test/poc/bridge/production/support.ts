import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { cp, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { IPC_LIMITS, type IpcBridgeConnection } from '../../../../../shared/src/bridge/ipc/connection.ts'
import { createIpcFrameDecoder, encodeIpcFrame, type IpcFrame } from '../../../../../shared/src/bridge/ipc/frame.ts'
const exec = promisify(execFile)
const templates = fileURLToPath(new URL('../../../../templates/gateway/', import.meta.url))
export async function rawProductionPeer(connection: IpcBridgeConnection) {
  const socket = createConnection(connection.path), frames: IpcFrame[] = [], decoder = createIpcFrameDecoder()
  let closed = false
  const done = new Promise<void>(resolve => socket.once('close', () => { closed = true; resolve() }))
  socket.on('error', () => {})
  socket.on('data', data => frames.push(...decoder.push(data)))
  await once(socket, 'connect')
  return { socket, frames, get closed() { return closed }, done,
    send(frame: IpcFrame) { socket.write(encodeIpcFrame(frame)) },
    hello() { socket.write(encodeIpcFrame({ kind: 1, mode: 0, requestId: 0n, metadata: { token: connection.token, gatewayArtifactId: connection.gatewayArtifactId, clientNonce: 'a'.repeat(32) }, payload: new Uint8Array() })) },
    async close() { socket.destroy(); await done },
  }
}
export async function moduleHash(directory: string): Promise<string> {
  const files = await Promise.all(['go.mod', 'go.sum', 'go.work', 'go.work.sum'].map(name => readFile(join(directory, name)).catch(error => { if (error.code === 'ENOENT') return Buffer.from('<absent>'); throw error })))
  return createHash('sha256').update(Buffer.concat(files)).digest('hex')
}
export async function prepareProduction() {
  const directory = await mkdtemp(join(tmpdir(), 'polyroute-production-ipc-'))
  try {
    await cp(fileURLToPath(new URL('.', import.meta.url)), directory, { recursive: true, filter: path => !path.endsWith('.ts') })
    for (const name of ['ipc_frame.go', 'ipc_json.go', 'ipc_server.go', 'ipc_v3.go', 'ipc_stream.go', 'ipc_transport_windows.go', 'ipc_transport_unix.go']) await copyFile(join(templates, name), join(directory, name))
    await copyFile(fileURLToPath(new URL('../../../../../shared/test/bridge/ipc/v3vectors.json', import.meta.url)), join(directory, 'v3vectors.json'))
    const before = await moduleHash(directory), env = { ...process.env, GOWORK: 'off', GOTOOLCHAIN: 'local' }
    const runGo = async (args: string[], extra: Record<string, string> = {}) => {
      try { return await exec('go', args, { cwd: directory, env: { ...env, ...extra }, windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 }) }
      catch(error){const failure=error as Error & {stdout?:string;stderr?:string};throw new Error([failure.message,failure.stdout,failure.stderr].filter(Boolean).join('\n'))}
      finally { if (await moduleHash(directory) !== before) throw new Error('Go module metadata changed') }
    }
    await runGo(['test', '-mod=readonly', '-count=1', '-v', './...'])
    const executable = join(directory, process.platform === 'win32' ? 'host.exe' : 'host')
    await runGo(['build', '-mod=readonly', '-o', executable, '.'])
    const children = new Set<ChildProcess>()
    return { directory, runGo,
      async start() {
        const token = randomBytes(24).toString('hex')
        const child = spawn(executable, [], { cwd: directory, env: { ...env, POLYROUTE_IPC_TEST_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        children.add(child)
        let diagnostic = ''
        child.stderr!.on('data', chunk => { diagnostic += chunk })
        const closed = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => { children.delete(child); resolve() }) })
        const lines = createInterface({ input: child.stdout! }), inbox: string[] = []
        let waiter: ((value: string) => void) | undefined
        lines.on('line', line => { if (waiter) { const resolve = waiter; waiter = undefined; resolve(line) } else inbox.push(line) })
        async function next(): Promise<any> {
          let timer: ReturnType<typeof setTimeout> | undefined
          try { return JSON.parse(await Promise.race([
            inbox.length ? Promise.resolve(inbox.shift()!) : new Promise<string>(resolve => { waiter = resolve }),
            closed.then(() => { throw new Error(diagnostic || 'IPC host exited') }),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('IPC host response timed out')), 5000) }),
          ])) } finally { clearTimeout(timer) }
        }
        try {
          const startup = await next()
          const connection: IpcBridgeConnection = { protocolVersion: 2, ...startup, token, ...IPC_LIMITS }
          return { connection, child, diagnostic: () => diagnostic, control: async (command: string) => { child.stdin!.write(command + String.fromCharCode(10)); return next() },
            async stop() { child.stdin?.end(); let timer: ReturnType<typeof setTimeout> | undefined; try { await Promise.race([closed, new Promise<void>(resolve => { timer = setTimeout(() => { child.kill(); resolve() }, 3000) })]); await closed } finally { clearTimeout(timer); lines.close() } },
          }
        } catch (error) { child.kill(); await closed; lines.close(); throw error }
      },
      async close() {
        await Promise.all([...children].map(async child => {
          if (child.exitCode !== null || child.signalCode !== null) return
          const stopped = once(child, 'close'); child.kill(); await stopped
        }))
        await rm(directory, { recursive: true, force: true, maxRetries: 5 })
      },
    }
  } catch (error) { await rm(directory, { recursive: true, force: true, maxRetries: 5 }); throw error }
}
