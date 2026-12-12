import { execFile } from 'node:child_process'
import { cpus, platform, release, totalmem } from 'node:os'
import { promisify } from 'node:util'
const execute = promisify(execFile)
export async function environment(root) {
  const git = async args => (await execute('git', args, { cwd: root, windowsHide: true })).stdout.trim()
  return { recordedAt: new Date().toISOString(), sourceCommit: await git(['rev-parse', 'HEAD']),
    sourceStatus: await git(['status', '--porcelain']), command: process.argv.slice(1),
    machine: { node: process.version, go: (await execute('go', ['version'], { windowsHide: true })).stdout.trim(),
      os: platform(), release: release(), arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryBytes: totalmem() } }
}
