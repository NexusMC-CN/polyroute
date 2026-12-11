import { randomBytes } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export function createGoBuildId(): string {
  return 'build_' + randomBytes(16).toString('hex')
}

export function validateGoBuildId(buildId: string): void {
  if (!/^build_[a-f0-9]{32}$/.test(buildId)) throw new Error('Invalid Go build staging ID: ' + buildId)
}

/** Create one exclusively owned namespace, without adopting or deleting old builds. */
export async function prepareGoStagingDirectory(allowedRoot: string, buildId: string): Promise<string> {
  validateGoBuildId(buildId)
  let directory = allowedRoot
  for (const segment of ['polyroute_generated', 'staging']) {
    directory = join(directory, segment)
    try { await mkdir(directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (!(await lstat(directory)).isDirectory()) throw new Error('Unsafe generated Go package directory: ' + directory)
    try {
      await lstat(join(directory, 'go.mod'))
      throw new Error('Nested module in generated Go package directory: ' + directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const staging = join(directory, buildId)
  await mkdir(staging)
  return staging
}
