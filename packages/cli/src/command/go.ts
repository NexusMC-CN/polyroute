import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { projectPath, readConfig } from '../config/index.js'

interface GoCommandOptions {
  stdout: (value: string) => void
  stderr: (value: string) => void
  signal?: AbortSignal
}

const usage = 'Usage: polyroute go get <module[@version]...>'
const moduleQuery = /^[A-Za-z0-9][A-Za-z0-9._~+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~+-]*)*(?:@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/

/** Only this explicit command may ask native Go tooling to update application dependencies. */
export async function goCommand(projectRoot: string, args: readonly string[], options: GoCommandOptions): Promise<void> {
  if (args[0] !== 'get' || args.length < 2) throw new Error(usage)
  const modules = args.slice(1)
  for (const dependency of modules) {
    if (!moduleQuery.test(dependency) || ['go', 'toolchain', 'all', 'std', 'cmd'].includes(dependency.split('@')[0]!)) {
      throw new Error('Unsupported Go dependency argument: ' + dependency + '\n' + usage)
    }
  }
  const config = await readConfig(projectRoot)
  const root = await realpath(projectRoot)
  const cwd = await realpath(resolve(root, config.goModuleDir))
  projectPath(root, cwd)
  const moduleFile = await stat(join(cwd, 'go.mod')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!moduleFile?.isFile()) throw new Error('goModuleDir must select a Go module directory containing go.mod: ' + cwd)
  const child = spawn('go', ['get', ...modules], {
    cwd, windowsHide: true, shell: false, signal: options.signal,
    env: { ...process.env, GOTOOLCHAIN: 'local' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stdout = createInterface({ input: child.stdout! })
  const stderr = createInterface({ input: child.stderr! })
  stdout.on('line', options.stdout)
  stderr.on('line', options.stderr)
  try {
    await new Promise<void>((done, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        if (code === 0) done()
        else reject(new Error('go get failed' + (signal ? ' (signal ' + signal + ')' : ' (exit ' + code + ')')))
      })
    })
  } finally {
    stdout.close()
    stderr.close()
  }
}
