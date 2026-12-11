import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const execute = promisify(execFile)
const bin = fileURLToPath(new URL('../../dist/cli.js', import.meta.url))
const fixture = fileURLToPath(new URL('../../../../fixtures/polyglot-app/', import.meta.url))
const repository = dirname(dirname(fixture.replace(/[\\/]$/, '')))
interface Generation { generationId: string; gatewayArtifactId: string; goRegistryId: string; nodeArtifactId: string; gatewayPid: number; nodePid: number; publicAddress: string }

async function eventually<T>(check: () => T | Promise<T>): Promise<T> {
  const deadline = Date.now() + 45_000
  for (;;) {
    try { return await check() } catch (error) {
      if (Date.now() >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

it('keeps middleware updates immutable, reuses the Gateway for Node edits, preserves failures and rolls back policy', async () => {
  const root = await mkdtemp(join(repository, '.polyroute-test-'))
  let child: ReturnType<typeof fork> | undefined
  let exited: Promise<unknown> | undefined
  let lines: ReturnType<typeof createInterface> | undefined
  try {
    await cp(fixture, root, { recursive: true })
    const moduleFile = await readFile(join(root, 'go.mod'), 'utf8')
    const modulePath = /^module\s+(\S+)/m.exec(moduleFile)![1]!
    const policy = join(root, 'internal/policy/policy.go')
    const helper = join(root, 'internal/policyvalue/value.go')
    await mkdir(dirname(policy), { recursive: true })
    await mkdir(dirname(helper), { recursive: true })
    const policySource = [
      'package policy',
      'import ("net/http"; "' + modulePath + '/internal/policyvalue")',
      'func Auth(next http.Handler) http.Handler { return http.HandlerFunc(func(w http.ResponseWriter,r *http.Request) {',
      ' if r.Header.Get("X-Access") != "allowed" { http.Error(w,"denied",401); return }',
      ' w.Header().Set("X-Policy",policyvalue.Value); next.ServeHTTP(w,r)',
      '}) }',
    ].join('\n')
    await writeFile(policy, policySource)
    await writeFile(helper, 'package policyvalue\nconst Value = "v1"\n')
    await writeFile(join(root, 'polyroute.config.ts'), 'export default ' + JSON.stringify({ gateway: { middleware: [{ package: modulePath + '/internal/policy', function: 'Auth' }] } }))
    child = fork(bin, ['dev', '--port', '0'], { cwd: root, execArgv: [], silent: true, windowsHide: true })
    let stderr = ''
    child.stderr!.on('data', chunk => { stderr += chunk })
    const pending: Generation[] = []
    lines = createInterface({ input: child.stdout! })
    lines.on('line', line => pending.push(JSON.parse(line) as Generation))
    exited = once(child, 'exit')
    const next = () => eventually(() => {
      if (child!.exitCode !== null) throw new Error('CLI exited: ' + stderr)
      const generation = pending.shift()
      if (!generation) throw new Error('Waiting for generation: ' + stderr.slice(-3000))
      return generation
    })
    const initial = await next()
    const request = (path: string, authorized = true) => fetch('http://' + initial.publicAddress + path, { headers: authorized ? { 'X-Access': 'allowed' } : {}, signal: AbortSignal.timeout(3000) })
    for (const path of ['/go-health', '/profiles/me']) {
      const denied = await request(path, false)
      expect(denied.status).toBe(401)
      await denied.text()
      const accepted = await request(path)
      expect(accepted.headers.get('x-policy')).toBe('v1')
      await accepted.text()
    }
    const health = await request('/readyz', false)
    expect(health.status).toBe(200)
    await health.text()
    await writeFile(join(root, 'src/user/label.ts'), "export const userLabel = 'middleware-node-update'\n")
    const node = await next()
    expect(node.gatewayPid).toBe(initial.gatewayPid)
    expect(node.gatewayArtifactId).toBe(initial.gatewayArtifactId)
    expect(node.nodePid).not.toBe(initial.nodePid)
    await writeFile(helper, 'package policyvalue\nconst Value = "v2"\n')
    const gateway = await next()
    expect(gateway.gatewayPid).not.toBe(node.gatewayPid)
    expect(gateway.gatewayArtifactId).not.toBe(node.gatewayArtifactId)
    expect(gateway.goRegistryId).toBe(node.goRegistryId)
    expect(gateway.nodeArtifactId).toBe(node.nodeArtifactId)
    const updated = await request('/profiles/me')
    expect(updated.headers.get('x-policy')).toBe('v2')
    expect(await updated.json()).toMatchObject({ user: 'middleware-node-update' })
    await writeFile(policy, policySource + '\nfunc broken(\n')
    await eventually(() => expect(stderr).toMatch(/syntax error|expected.*\)/i))
    const pointer = JSON.parse(await readFile(join(root, '.polyroute/current.json'), 'utf8')) as { generationId: string }
    expect(pointer.generationId).toBe(gateway.generationId)
    const survived = await request('/go-health')
    expect(survived.headers.get('x-policy')).toBe('v2')
    expect(await survived.text()).toBe('go-healthy')
    await writeFile(policy, policySource)
    await execute(process.execPath, [bin, 'rollback', node.generationId], { cwd: root, windowsHide: true })
    const rollback = await next()
    expect(rollback.generationId).toBe(node.generationId)
    expect(rollback.gatewayArtifactId).toBe(node.gatewayArtifactId)
    const restored = await request('/profiles/me')
    expect(restored.headers.get('x-policy')).toBe('v1')
    expect(await restored.json()).toMatchObject({ user: 'middleware-node-update' })
    expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(moduleFile)
  } finally {
    lines?.close()
    if (child?.connected) child.disconnect()
    const timer = setTimeout(() => child?.kill(), 5000)
    try { await exited } finally { clearTimeout(timer) }
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 240_000)
