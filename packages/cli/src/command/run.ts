import { resolve } from 'node:path'
import { buildCommand } from './build.js'
import { devCommand } from './dev.js'
import { initCommand } from './init.js'
import { rollbackCommand } from './rollback.js'
import { startCommand } from './start.js'
import { routesCommand } from './routes.js'
import { goCommand } from './go.js'

export interface CliOptions {
  cwd?: string
  stdout?: (value: string) => void
  stderr?: (value: string) => void
  signal?: AbortSignal
}

export async function runCli(argv = process.argv.slice(2), options: CliOptions = {}): Promise<void> {
  const root = resolve(options.cwd ?? process.cwd())
  const stdout = options.stdout ?? ((value: string) => process.stdout.write(value + '\n'))
  const stderr = options.stderr ?? ((value: string) => process.stderr.write(value + '\n'))
  const [command, ...args] = argv
  const usage = 'Usage: polyroute <init|build|start|dev|rollback|routes|go> [--json]\n       polyroute go get <module[@version]...>'
  try {
    if (command === '--help' || command === '-h') return stdout(usage)
    if ((command === 'init' || command === 'build') && args.length) throw new Error(usage)
    if (command === 'init') return await initCommand(root)
    if (command === 'go') return await goCommand(root, args, { stdout, stderr, signal: options.signal })
    if (command === 'build') return stdout(JSON.stringify(await buildCommand(root, { onDiagnostic: stderr })))
    if (command === 'routes') {
      if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) throw new Error(usage)
      return stdout(await routesCommand(root, args[0] === '--json'))
    }
    if (command === 'start' || command === 'dev') {
      // Register before startup so a shutdown request also cancels a slow initial build.
      const shutdown = new AbortController()
      const stop = () => shutdown.abort()
      options.signal?.addEventListener('abort', stop, { once: true })
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      process.once('disconnect', stop)
      if (options.signal?.aborted || process.connected === false) stop()
      try {
        const flags = parseServerFlags(args)
        const ready = (status: unknown) => stdout(JSON.stringify(status))
        const runtime = command === 'start'
          ? await startCommand(root, flags, ready, stderr)
          : await devCommand(root, flags, ready, stderr)
        try {
          if (!shutdown.signal.aborted) {
            await new Promise<void>((done) => shutdown.signal.addEventListener('abort', () => done(), { once: true }))
          }
        } finally {
          await runtime.close()
        }
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        process.off('disconnect', stop)
        options.signal?.removeEventListener('abort', stop)
      }
      return
    }
    if (command === 'rollback' && args.length <= 1) return await rollbackCommand(root, args[0])
    throw new Error(usage)
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

function parseServerFlags(args: readonly string[]) {
  const result: { host?: string; port?: number } = {}
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!
    const value = args[++index]
    if (!value) throw new Error(flag + ' requires a value')
    if (flag === '--host') result.host = value
    else if (flag === '--port') {
      if (!/^\d+$/.test(value)) throw new Error('--port must be an integer')
      result.port = Number(value)
    } else throw new Error('Unknown option: ' + flag)
  }
  return result
}
