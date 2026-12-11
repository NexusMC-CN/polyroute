import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const execute = promisify(execFile)
const bin = fileURLToPath(new URL('../../dist/cli.js', import.meta.url))
const fixture = fileURLToPath(new URL('../../../../fixtures/polyglot-app/', import.meta.url))
const repository = dirname(dirname(fixture.replace(/[\\/]$/, '')))

async function project() {
  const root = await mkdtemp(join(repository, '.polyroute-test-'))
  await cp(fixture, root, { recursive: true })
  return root
}

function command(root: string, ...args: string[]) {
  return execute(process.execPath, [bin, ...args], { cwd: root, windowsHide: true })
}

interface RunningGeneration {
  generationId: string
  gatewayArtifactId: string
  nodeArtifactId: string
  goRegistryId: string
  publicAddress: string
  gatewayPid: number
  nodePid: number
}

async function serve(root: string, action: 'start' | 'dev') {
  const child = fork(bin, [action, '--port', '0'], {
    cwd: root, execArgv: [], windowsHide: true, silent: true,
  })
  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr += chunk })
  const lines = createInterface({ input: child.stdout! })
  const pending: RunningGeneration[] = []
  lines.on('line', (line) => pending.push(JSON.parse(line) as RunningGeneration))
  const exited = once(child, 'exit')
  async function next(): Promise<RunningGeneration> {
    return eventually(() => {
      if (child.exitCode !== null) throw new Error(action + ' exited with ' + child.exitCode + '\n' + stderr)
      const ready = pending.shift()
      if (!ready) throw new Error('Waiting for ' + action + '\n' + stderr)
      return ready
    })
  }
  async function stop() {
    lines.close()
    if (child.connected) child.disconnect()
    const kill = setTimeout(() => child.kill(), 5_000)
    try {
      await exited
    } finally {
      clearTimeout(kill)
    }
  }
  return { next, stop, stderr: () => stderr.slice(-6000) }
}

async function eventually<T>(check: () => T | Promise<T>): Promise<T> {
  const deadline = Date.now() + 35_000
  for (;;) {
    try {
      return await check()
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
}

function request(generation: RunningGeneration, path: string, method = 'GET') {
  return fetch('http://' + generation.publicAddress + path, { method, signal: AbortSignal.timeout(3_000) })
}

test('build and start serve TypeScript, Go and ReScript through one Gateway', { timeout: 150_000 }, async () => {
  const root = await project()
  try {
    const built = JSON.parse((await command(root, 'build')).stdout) as RunningGeneration
    const manifest = JSON.parse(await readFile(join(root, '.polyroute/builds', built.generationId, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({
      gatewayArtifactId: built.gatewayArtifactId, nodeArtifactId: built.nodeArtifactId, goRegistryId: built.goRegistryId,
    })
    const server = await serve(root, 'start')
    try {
      const ready = await server.next()
      expect(ready.generationId).toBe(built.generationId)
      expect(await (await request(ready, '/users/me')).json()).toEqual({ language: 'typescript', user: 'me', pid: ready.nodePid })
      expect(await (await request(ready, '/users/42?query=1')).json()).toEqual({ language: 'go', id: '42', pid: ready.gatewayPid })
      expect(ready.gatewayPid).not.toBe(ready.nodePid)
      expect(await (await request(ready, '/catalog')).text()).toBe('rescript-catalog')
      expect(await (await request(ready, '/go-health')).text()).toBe('go-healthy')
      expect((await request(ready, '/livez')).status).toBe(200)
      expect((await request(ready, '/readyz')).status).toBe(200)

      const fallback = await request(ready, '/users/me', 'HEAD')
      expect(fallback.headers.get('x-route-handler')).toBe('typescript-get')
      expect(await fallback.text()).toBe('')
      expect((await request(ready, '/users/42', 'HEAD')).headers.get('x-route-handler')).toBe('go-head')
      expect((await request(ready, '/users/me', 'OPTIONS')).headers.get('x-route-handler')).toBe('typescript-options')
      const disallowed = await request(ready, '/users/me', 'POST')
      expect(disallowed.status).toBe(405)
      expect(disallowed.headers.get('allow')?.split(/, */).sort()).toEqual(['GET', 'HEAD', 'OPTIONS'])
      for (const path of ['/missing', '/Users/me']) expect((await request(ready, path)).status, path).toBe(404)
      expect((await request(ready, '/users/me/')).status).toBe(404)
      expect((await request(ready, '/users/%FF')).status).toBe(400)
    } finally {
      await server.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('dev publishes Node and Go updates and rolls back the running application', { timeout: 200_000 }, async () => {
  const root = await project()
  const server = await serve(root, 'dev')
  try {
    const initial = await server.next()
    process.kill(initial.gatewayPid, 'SIGTERM')
    const recovered = await server.next()
    expect(recovered.generationId).toBe(initial.generationId)
    expect(recovered.gatewayPid).not.toBe(initial.gatewayPid)
    expect(recovered.nodePid).toBe(initial.nodePid)
    expect((await request(recovered, '/go-health')).status).toBe(200)
    const label = join(root, 'src/user/label.ts')
    await writeFile(label, "export const userLabel = 'new'\n")
    const nodeUpdate = await server.next()
    expect(nodeUpdate.gatewayPid).toBe(recovered.gatewayPid)
    expect(nodeUpdate.gatewayArtifactId).toBe(recovered.gatewayArtifactId)
    expect(nodeUpdate.goRegistryId).toBe(recovered.goRegistryId)
    expect(nodeUpdate.nodePid).not.toBe(recovered.nodePid)
    expect(nodeUpdate.nodeArtifactId).not.toBe(recovered.nodeArtifactId)
    expect(await (await request(nodeUpdate, '/users/me')).json()).toMatchObject({ user: 'new' })

    await writeFile(label, 'export const userLabel =\n')
    await eventually(() => {
      expect(server.stderr()).toMatch(/TypeScript build failed/)
      expect(server.stderr()).toMatch(/TS1109/)
    })
    expect(await (await request(nodeUpdate, '/users/me')).json()).toMatchObject({ user: 'new' })

    const goRoute = join(root, 'src/routes/go-health/route.go')
    await writeFile(goRoute, (await readFile(goRoute, 'utf8')).replace('go-healthy', 'new-go'))
    const gatewayUpdate = await server.next()
    expect(gatewayUpdate.publicAddress).toBe(recovered.publicAddress)
    expect(gatewayUpdate.gatewayPid).not.toBe(recovered.gatewayPid)
    expect(gatewayUpdate.gatewayArtifactId).not.toBe(nodeUpdate.gatewayArtifactId)
    expect(gatewayUpdate.goRegistryId).not.toBe(nodeUpdate.goRegistryId)
    expect(gatewayUpdate.nodeArtifactId).toBe(nodeUpdate.nodeArtifactId)
    const generationManifest = JSON.parse(await readFile(join(root, '.polyroute/builds', gatewayUpdate.generationId, 'manifest.json'), 'utf8'))
    const userGetRoutes = generationManifest.routes
      .filter((route: { path: string; method: string }) => route.path.startsWith('/users/') && route.method === 'GET')
      .map((route: { path: string; runtime: string }) => [route.path, route.runtime])
    expect(userGetRoutes).toContainEqual(['/users/me', 'node'])
    expect(userGetRoutes).toContainEqual(['/users/:id', 'go'])
    expect(generationManifest.routes.map((route: { path: string; runtime: string; entry?: string }) => [route.path, route.runtime, route.entry]))
      .toContainEqual(['/users/me', 'node', expect.any(String)])
    expect(await (await request(gatewayUpdate, '/go-health')).text()).toBe('new-go')
    expect(await (await request(gatewayUpdate, '/users/me')).json(), JSON.stringify(generationManifest.routes))
      .toMatchObject({ language: 'typescript', user: 'new' })

    await writeFile(label, "export const userLabel = 'new-again'\n")
    const restoredNode = await server.next()
    expect(restoredNode.gatewayPid).toBe(gatewayUpdate.gatewayPid)
    expect(restoredNode.nodeArtifactId).not.toBe(gatewayUpdate.nodeArtifactId)
    expect(await (await request(restoredNode, '/users/me')).json()).toMatchObject({ user: 'new-again' })

    await command(root, 'rollback')
    const rolledBack = await server.next()
    expect(rolledBack.generationId).toBe(gatewayUpdate.generationId)
    expect(rolledBack.nodeArtifactId).toBe(gatewayUpdate.nodeArtifactId)
    const rollbackManifest = JSON.parse(await readFile(join(root, '.polyroute/builds', rolledBack.generationId, 'manifest.json'), 'utf8'))
    expect(rollbackManifest.routes.map((route: { path: string; method: string; runtime: string }) => [route.path, route.method, route.runtime]))
      .toContainEqual(['/users/me', 'GET', 'node'])
    expect(await (await request(rolledBack, '/go-health')).text()).toBe('new-go')
    expect(await (await request(rolledBack, '/users/me')).json()).toMatchObject({ user: 'new' })

    await command(root, 'rollback')
    const toggled = await server.next()
    expect(toggled.generationId).toBe(restoredNode.generationId)
  } finally {
    await server.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('init creates the starter project and preserves existing files', async () => {
  const root = await mkdtemp(join(repository, '.polyroute-test-'))
  try {
    const goMod = join(root, 'go.mod')
    await writeFile(goMod, 'module example.com/existing\n\ngo 1.26\n')
    await command(root, 'init')
    expect(await readFile(goMod, 'utf8')).toBe('module example.com/existing\n\ngo 1.26\n')
    expect(await readFile(join(root, 'polyroute.config.ts'), 'utf8')).toContain('export default')
    expect(await readFile(join(root, 'src/routes/catalog/route_CatalogRoute.res'), 'utf8')).toContain('let get')
    expect(await readFile(join(root, 'src/routes/hello/route.ts'), 'utf8')).toContain('function GET')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
