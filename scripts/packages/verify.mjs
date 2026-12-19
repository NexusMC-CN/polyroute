import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../../', import.meta.url))
const packages = [
  ['polyroute', '@nexusmc-cn/polyroute'],
  ['core', '@nexusmc-cn/polyroute-core'],
  ['cli', '@nexusmc-cn/polyroute-cli'],
  ['node', '@nexusmc-cn/polyroute-node'],
  ['typescript', '@nexusmc-cn/polyroute-typescript'],
  ['rescript', '@nexusmc-cn/polyroute-rescript'],
  ['go', '@nexusmc-cn/polyroute-go'],
  ['autoload', '@nexusmc-cn/polyroute-autoload'],
  ['plugin', '@nexusmc-cn/polyroute-plugin'],
  ['shared', '@nexusmc-cn/polyroute-shared'],
]

// npm's JS entry works with execFile on Windows without starting a command shell.
async function findNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
  ].filter(Boolean)
  const { stdout } = await exec(process.platform === 'win32' ? 'where.exe' : 'which', ['npm'])
  for (const command of stdout.trim().split(/\r?\n/)) {
    candidates.push(join(dirname(command), 'node_modules/npm/bin/npm-cli.js'))
    if (process.platform !== 'win32') candidates.push(command)
  }
  for (const candidate of candidates) {
    if (!/(?:npm-cli\.js|\/npm)$/.test(candidate)) continue
    try {
      await access(candidate)
      return candidate
    } catch {}
  }
  throw new Error('Unable to locate npm CLI for package verification')
}
const npmCli = await findNpmCli()

for (const [directory, name] of packages) {
  const cwd = join(root, 'packages', directory)
  const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
  assert.equal(manifest.name, name)
  assert.equal(manifest.version, '0.3.0')
  // Published packages depend on Fastify core, not application ecosystem plugins.
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      assert(!dependency.startsWith('@fastify/') && dependency !== 'fastify-plugin', `${name}: application Fastify plugin ${dependency} must not be bundled`)
    }
  }
  await access(join(cwd, 'dist/index.js'))
  await access(join(cwd, 'dist/index.d.ts'))
  const { stdout } = await exec(process.execPath,
    [npmCli, 'pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  const [pack] = JSON.parse(stdout)
  assert.equal(pack.name, name)
  const files = pack.files.map(({ path }) => path)
  assert(files.includes('dist/index.js'), `${name}: missing JavaScript entry`)
  assert(files.includes('dist/index.d.ts'), `${name}: missing type declarations`)
  for (const path of files) {
    assert(!/(^|\/)(?:node_modules|test|testdata|fixtures|\.polyroute|\.git)(?:\/|$)/.test(path), `${name}: unexpected ${path}`)
    assert(!/(?:^|\/)(?:\.env(?:\..*)?|id_rsa|id_ed25519)$|\.(?:pem|key|p12|tsbuildinfo)$/.test(path), `${name}: private/build input ${path}`)
    assert(/^(?:package\.json|(?:LICENSE|COPYING|NOTICE)(?:\..*)?|README(?:\..*)?|dist\/|templates\/|bindings\/)/.test(path), `${name}: undeclared file ${path}`)
  }
  if (directory === 'cli') {
    assert.equal(manifest.bin.polyroute, './dist/cli.js')
    assert(files.includes('dist/cli.js'), `${name}: missing CLI executable`)
    assert((await readFile(join(cwd, 'dist/cli.js'), 'utf8')).startsWith('#!/usr/bin/env node'), `${name}: missing CLI shebang`)
  }
  if (directory === 'go') {
    for (const path of ['templates/gateway/main.go', 'templates/gateway/control.go', 'templates/gateway/registry.go', 'templates/gateway/middleware.go', 'templates/gateway/bridge.go', 'templates/gateway/activation.go', 'templates/gateway/lifecycle.go', 'templates/gateway/ingress.go', 'templates/ingress/main.go', 'templates/go-inspect/main.go']) {
      assert(files.includes(path), `${name}: missing ${path}`)
    }
  }
  if (directory === 'rescript') assert(files.some((path) => /^bindings\/.*\.res$/.test(path)), `${name}: missing ReScript bindings`)
  console.log(`${name}: ${files.length} files, ${pack.size} packed bytes`)
}
console.log('Verified all 10 PolyRoute package manifests and file lists.')
