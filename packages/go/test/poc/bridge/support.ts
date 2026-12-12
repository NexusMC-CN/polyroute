import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
export const fixtureDirectory = fileURLToPath(new URL('../../../../../fixtures/bridge-ipc/', import.meta.url))

/** Run fixture work outside the checkout; all compiler output is disposable. */
export async function withFixtureCopy<T>(action: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'polyroute-ipc-'))
  try {
    await cp(fixtureDirectory, directory, { recursive: true, filter: path => !path.includes('node_modules') })
    return await action(directory)
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3 }) }
}

export async function runFixtureGoTests(): Promise<string> {
  return withFixtureCopy(async directory => {
    const result = await execute('go', ['test', '-mod=readonly', './src/gateway'], { cwd: directory, windowsHide: true, timeout: 120000 })
    return result.stdout
  })
}

export interface FixtureServer {
  connection: { path: string; token: string; gatewayArtifactId: string }
  startup: { path: string; gatewayArtifactId: string }
  child: ChildProcess
  stdout(): string
  stop(): Promise<void>
}
export interface PreparedFixture {
  directory: string
  compileBridge(): Promise<string>
  start(options?: { path?: string }): Promise<FixtureServer>
  verifyVendorBuild(): Promise<void>
  close(): Promise<void>
}

async function metadata(directory: string): Promise<string> {
  const files = await Promise.all(['go.mod', 'go.sum', 'go.work', 'go.work.sum'].map(name =>
    readFile(join(directory, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return Buffer.from('<absent>')
      throw error
    })))
  return createHash('sha256').update(Buffer.concat(files)).digest('hex')
}

async function npmCli(): Promise<string> {
  const located = await execute(process.platform === 'win32' ? 'where.exe' : 'which', ['npm'])
  const commands = located.stdout.trim().split(/\r?\n/)
  const candidates = [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    ...commands.map(command => join(dirname(command), 'node_modules/npm/bin/npm-cli.js'))]
  if (process.platform !== 'win32') candidates.push(...commands)
  for (const candidate of candidates) { try { await access(candidate); return candidate } catch {} }
  throw new Error('npm CLI not found')
}

/** Installs the standalone application and builds only inside its disposable copy. */
export async function prepareFixture(): Promise<PreparedFixture> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'polyroute-ipc-app-')))
  const servers = new Set<FixtureServer>()
  try {
    await cp(fixtureDirectory, directory, { recursive: true, filter: path => !path.includes('node_modules') })
    await execute(process.execPath, [await npmCli(), 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: directory, windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    })
    const before = await metadata(directory)
    const executable = join(directory, process.platform === 'win32' ? 'gateway.exe' : 'gateway')
    const goEnvironment = { ...process.env, GOWORK: 'off', GOTOOLCHAIN: 'local' }
    await execute('go', ['build', '-mod=readonly', '-o', executable, './src/gateway'], {
      cwd: directory, env: goEnvironment, windowsHide: true, timeout: 120000,
    })
    if (await metadata(directory) !== before) throw new Error('readonly build rewrote Go module metadata')
    return {
      directory,
      async compileBridge() {
        const root = fileURLToPath(new URL('../../../../../', import.meta.url))
        await execute(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2022',
          '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--types', 'node', '--typeRoots', join(root, 'node_modules/@types'),
          '--strict', '--skipLibCheck', '--rootDir', 'src', '--outDir', 'build',
          'src/bridge/frame.ts', 'src/bridge/connection.ts', 'src/bridge/json.ts', 'src/bridge/client.ts'],
          { cwd: directory, windowsHide: true, timeout: 30000 })
        return join(directory, 'build/bridge/client.js')
      },
      async start(options = {}) {
        const token = randomBytes(24).toString('hex')
        const child = spawn(executable, options.path ? ['--path', options.path] : [], {
          cwd: directory, env: { ...goEnvironment, POLYROUTE_IPC_TOKEN: token },
          stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        })
        const closed = new Promise<void>((resolve, reject) => {
          child.once('error', reject); child.once('close', () => resolve())
        })
        let output = '', diagnostic = ''
        child.stdout!.on('data', data => { output += data })
        child.stderr!.on('data', data => { diagnostic += data })
        const lines = createInterface({ input: child.stdout! })
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const [line] = await Promise.race([
            once(lines, 'line'), closed.then(() => { throw new Error(diagnostic || 'IPC fixture exited before startup') }),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('IPC fixture startup timed out')), 5000) }),
          ]) as [string]
          const startup = JSON.parse(line) as { path: string; gatewayArtifactId: string }
          if (typeof startup.path !== 'string' || startup.gatewayArtifactId !== 'fixture-gateway') throw new Error('Invalid IPC fixture startup')
          const server: FixtureServer = {
            startup, connection: { ...startup, token }, child, stdout: () => output,
            async stop() {
              child.stdin?.end()
              let killTimer: ReturnType<typeof setTimeout> | undefined
              try { await Promise.race([closed, new Promise<void>(resolve => { killTimer = setTimeout(() => { child.kill(); resolve() }, 3000) })]); await closed }
              finally { clearTimeout(killTimer); servers.delete(server) }
            },
          }
          servers.add(server)
          return server
        } catch (error) { child.kill(); await closed; throw error }
        finally { clearTimeout(timer); lines.close() }
      },
      async verifyVendorBuild() {
        await writeFile(join(directory, 'go.work'), 'go 1.26.0\n\nuse .\n')
        const workspaceMetadata = await metadata(directory)
        await execute('go', ['build', '-mod=readonly', '-o', join(directory, process.platform === 'win32' ? 'workspace.exe' : 'workspace-bin'), './src/gateway'], {
          cwd: directory, env: { ...goEnvironment, GOWORK: join(directory, 'go.work') }, windowsHide: true, timeout: 120000,
        })
        if (await metadata(directory) !== workspaceMetadata) throw new Error('workspace readonly build rewrote metadata')
        await rm(join(directory, 'go.work'))
        if (await metadata(directory) !== before) throw new Error('workspace preparation changed module metadata')
        await execute('go', ['mod', 'vendor'], { cwd: directory, env: goEnvironment, windowsHide: true, timeout: 120000 })
        const expected = await metadata(directory)
        await execute('go', ['build', '-mod=vendor', '-o', join(directory, process.platform === 'win32' ? 'vendor.exe' : 'vendor-bin'), './src/gateway'], {
          cwd: directory, env: goEnvironment, windowsHide: true, timeout: 120000,
        })
        if (await metadata(directory) !== expected || expected !== before) throw new Error('vendor build rewrote Go module metadata')
      },
      async close() { await Promise.all([...servers].map(server => server.stop())); await rm(directory, { recursive: true, force: true, maxRetries: 3 }) },
    }
  } catch (error) { await rm(directory, { recursive: true, force: true, maxRetries: 3 }); throw error }
}
