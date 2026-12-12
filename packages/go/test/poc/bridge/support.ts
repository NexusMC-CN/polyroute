import { execFile } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
