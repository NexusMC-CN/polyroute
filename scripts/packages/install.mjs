import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const repository = fileURLToPath(new URL('../../', import.meta.url))
const pnpmCli = process.env.npm_execpath
assert(pnpmCli, 'Run this check with pnpm verify:install')
const npmCandidates = [
  join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
]
let npmCli
for (const candidate of npmCandidates) {
  try { await access(candidate); npmCli = candidate; break } catch {}
}
assert(npmCli, 'Cannot find npm CLI next to Node.js')
const packageDirectories = ['polyroute', 'core', 'cli', 'node', 'typescript', 'rescript', 'go', 'autoload', 'plugin', 'shared']
const scratch = await mkdtemp(join(tmpdir(), 'polyroute-installed-'))
const tarballs = join(scratch, 'tarballs')
const project = join(scratch, 'application')
const env = { ...process.env, NODE_PATH: '' }
const options = { windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024, env }
let child
let closed
try {
  await mkdir(tarballs)
  await mkdir(project)
  for (const directory of packageDirectories) {
    await exec(process.execPath, [pnpmCli, 'pack', '--pack-destination', tarballs, '--json'], { ...options, cwd: join(repository, 'packages', directory) })
  }
  const packed = (await readdir(tarballs)).filter(file => file.endsWith('.tgz')).map(file => join(tarballs, file))
  assert.equal(packed.length, 10)
  await exec(process.execPath, [join(repository, 'packages/cli/dist/cli.js'), 'init'], { ...options, cwd: project })
  await exec(process.execPath, [npmCli, 'install', '--ignore-scripts', '--no-audit', '--no-fund', ...packed], { ...options, cwd: project })
  console.log('Installed 10 real tarballs and project-local compilers outside the workspace.')
  for (const directory of packageDirectories) {
    const name = directory === 'polyroute' ? 'polyroute' : 'polyroute-' + directory
    const manifest = JSON.parse(await readFile(join(project, 'node_modules/@nexusmc', name, 'package.json'), 'utf8'))
    for (const version of Object.values(manifest.dependencies ?? {})) assert(!version.startsWith('workspace:'))
  }
  await exec(process.execPath, ['--input-type=module', '-e', 'import { defineConfig, polyroute } from "@nexusmc/polyroute"; if (typeof defineConfig !== "function" || typeof polyroute !== "function") throw new Error("Missing public API")'], { ...options, cwd: project })
  await exec(process.execPath, [npmCli, 'run', 'build'], { ...options, cwd: project })
  const bin = join(project, 'node_modules/@nexusmc/polyroute/dist/cli.js')
  child = fork(bin, ['start', '--port', '0'], { cwd: project, execArgv: [], silent: true, windowsHide: true, env })
  closed = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout })
  let timer
  const ready = await new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Installed application startup timed out: ' + stderr)), 20000)
    lines.once('line', line => { try { resolve(JSON.parse(line)) } catch (error) { reject(error) } })
    child.once('error', reject)
    child.once('exit', code => reject(new Error('Installed application exited with ' + code + ': ' + stderr)))
  }).finally(() => { clearTimeout(timer); lines.close() })
  const base = 'http://' + ready.publicAddress
  for (const [path, expected] of [['/hello', '{"hello":"world"}'], ['/catalog', 'catalog'], ['/go-health', 'ok']]) {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200, path)
    assert.equal(await response.text(), expected, path)
  }
  assert.equal((await fetch(base + '/readyz', { signal: AbortSignal.timeout(5000) })).status, 200)
  console.log('Installed CLI init/build/start served TypeScript, ReScript and Go through one public port.')
} finally {
  if (child) {
    const timer = setTimeout(() => child.kill(), 5000)
    if (child.connected) child.disconnect()
    else child.kill()
    try { await closed } finally { clearTimeout(timer) }
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
}
