import { execFile, fork } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const execute = promisify(execFile)
const bin = fileURLToPath(new URL('../../dist/cli.js', import.meta.url))
const fixture = fileURLToPath(new URL('../../../../fixtures/polyglot-app/', import.meta.url))
const repository = dirname(dirname(fixture.replace(/[\\/]$/, '')))

async function project(freeNames = false) {
  const root = await mkdtemp(join(repository, '.polyroute-test-'))
  await cp(fixture, root, { recursive: true })
  if (freeNames) {
    await rename(join(root, 'src/routes/profiles/me/route.ts'), join(root, 'src/routes/profiles/me/Profile.ts'))
    await rename(join(root, 'src/routes/catalog/route_CatalogRoute.res'), join(root, 'src/routes/catalog/Catalog.res'))
    await mkdir(join(root, 'src/routes/helpers'))
    await writeFile(join(root, 'src/routes/helpers/values.ts'), 'throw new Error("helper must not execute"); export const label = "helper"')
    await writeFile(join(root, 'src/routes/helpers/Helpers.res'), 'let get = () => "hidden"\nlet label = get()')
    await writeFile(join(root, 'src/routes/helpers/Helpers.resi'), 'let label: string')
  }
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

test('build and start serve freely named TypeScript and ReScript alongside Go through one Gateway', { timeout: 150_000 }, async () => {
  const root = await project(true)
  try {
    const built = JSON.parse((await command(root, 'build')).stdout) as RunningGeneration
    const manifest = JSON.parse(await readFile(join(root, '.polyroute/builds', built.generationId, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({
      gatewayArtifactId: built.gatewayArtifactId, nodeArtifactId: built.nodeArtifactId, goRegistryId: built.goRegistryId,
    })
    const listed = JSON.parse((await command(root, 'routes', '--json')).stdout)
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/profiles/me', source: 'src/routes/profiles/me/Profile.ts', language: 'typescript' }),
      expect.objectContaining({ path: '/catalog', source: 'src/routes/catalog/Catalog.res', language: 'rescript' }),
    ]))
    expect(listed.some((route: { path: string }) => route.path === '/helpers')).toBe(false)
    const server = await serve(root, 'start')
    try {
      const ready = await server.next()
      expect(ready.generationId).toBe(built.generationId)
      expect(await (await request(ready, '/profiles/me')).json()).toEqual({ language: 'typescript', user: 'me', pid: ready.nodePid })
      expect(await (await request(ready, '/users/42?query=1')).json()).toEqual({ language: 'go', id: '42', pid: ready.gatewayPid })
      expect(ready.gatewayPid).not.toBe(ready.nodePid)
      expect(await (await request(ready, '/catalog')).text()).toBe('rescript-catalog')
      expect(await (await request(ready, '/go-health')).text()).toBe('go-healthy')
      expect((await request(ready, '/livez')).status).toBe(200)
      expect((await request(ready, '/readyz')).status).toBe(200)

      const fallback = await request(ready, '/profiles/me', 'HEAD')
      expect(fallback.headers.get('x-route-handler')).toBe('typescript-get')
      expect(await fallback.text()).toBe('')
      expect((await request(ready, '/users/42', 'HEAD')).headers.get('x-route-handler')).toBe('go-head')
      expect((await request(ready, '/profiles/me', 'OPTIONS')).headers.get('x-route-handler')).toBe('typescript-options')
      const disallowed = await request(ready, '/profiles/me', 'POST')
      expect(disallowed.status).toBe(405)
      expect(disallowed.headers.get('allow')?.split(/, */).sort()).toEqual(['GET', 'HEAD', 'OPTIONS'])
      for (const path of ['/missing', '/Users/me', '/helpers']) expect((await request(ready, path)).status, path).toBe(404)
      expect((await request(ready, '/profiles/me/')).status).toBe(404)
      expect((await request(ready, '/users/%FF')).status).toBe(400)
    } finally {
      await server.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('serves named Go catch-all params with precedence, frozen names and Node-only reuse', { timeout: 150_000 }, async () => {
  const root = await project(true)
  let server: Awaited<ReturnType<typeof serve>> | undefined
  try {
    const routes = {
      'files/[...path]': 'fmt.Fprintf(w, "rest=%s", r.PathValue("path"))',
      'files/[id]': 'fmt.Fprintf(w, "id=%s", r.PathValue("id"))',
      'files/read': 'fmt.Fprint(w, "static")',
      'nested/[id]/[...rest]': 'fmt.Fprintf(w, "%s:%s", r.PathValue("id"), r.PathValue("rest"))',
    }
    for (const [directory, body] of Object.entries(routes)) {
      await mkdir(join(root, 'src/routes', directory), { recursive: true })
      await writeFile(join(root, 'src/routes', directory, 'route.go'), 'package files\nimport ("net/http";"fmt")\nfunc GET(w http.ResponseWriter,r *http.Request) {' + body + '}\n')
    }
    server = await serve(root, 'dev')
    const initial = await server.next()
    for (const [path, body] of [['/files/read', 'static'], ['/files/a', 'id=a'], ['/files/a/b/c', 'rest=a/b/c'], ['/files/a%20b/c', 'rest=a b/c'], ['/files/%252F/c', 'rest=%2F/c'], ['/nested/42/a/b', '42:a/b']]) {
      const response = await request(initial, path)
      expect(response.status, path).toBe(200)
      expect(await response.text(), path).toBe(body)
    }
    for (const path of ['/files', '/files/', '/files/a/', '/files/a//b']) expect((await request(initial, path)).status, path).toBe(404)
    for (const path of ['/files/a%2Fb/c', '/files/a%5Cb/c', '/files/%FF/c']) expect((await request(initial, path)).status, path).toBe(400)
    const { request: rawRequest } = await import('node:http')
    const dotStatus = await new Promise<number | undefined>((resolve, reject) => {
      const raw = rawRequest('http://' + initial.publicAddress, { path: '/files/%2e%2e/c' }, response => { response.resume(); resolve(response.statusCode) })
      raw.on('error', reject)
      raw.end()
    })
    expect(dotStatus).toBe(400)
    const head = await request(initial, '/files/a/b', 'HEAD')
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    const options = await request(initial, '/files/a/b', 'OPTIONS')
    expect(options.status).toBe(204)
    expect(options.headers.get('allow')?.split(/, */).sort()).toEqual(['GET', 'HEAD', 'OPTIONS'])
    const rejected = await request(initial, '/files/a/b', 'POST')
    expect(rejected.status).toBe(405)
    expect(rejected.headers.get('allow')?.split(/, */).sort()).toEqual(['GET', 'HEAD'])

    const generation = join(root, '.polyroute/builds', initial.generationId)
    const manifest = JSON.parse(await readFile(join(generation, 'manifest.json'), 'utf8'))
    expect(manifest.routes).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/files/*', catchAllParam: 'path' })]))
    const tampered = { ...manifest, routes: manifest.routes.map((route: { path: string }) => route.path === '/files/*' ? { ...route, catchAllParam: 'other' } : route) }
    await writeFile(join(generation, 'tampered.json'), JSON.stringify(tampered))
    await expect(execute(join(generation, process.platform === 'win32' ? 'gateway.exe' : 'gateway'), [
      '--manifest', join(generation, 'tampered.json'), '--build-root', join(root, '.polyroute/builds'), '--check',
    ], { cwd: root, windowsHide: true })).rejects.toThrow(/compiled handlerKey/)

    await writeFile(join(root, 'src/user/label.ts'), "export const userLabel = 'catchall-update'\n")
    const updated = await server.next()
    expect(updated.gatewayPid).toBe(initial.gatewayPid)
    expect(updated.gatewayArtifactId).toBe(initial.gatewayArtifactId)
    expect(updated.goRegistryId).toBe(initial.goRegistryId)
    expect(await (await request(updated, '/files/a/b')).text()).toBe('rest=a/b')
    expect(await (await request(updated, '/profiles/me')).json()).toMatchObject({ user: 'catchall-update' })
    const updatedManifest = JSON.parse(await readFile(join(root, '.polyroute/builds', updated.generationId, 'manifest.json'), 'utf8'))
    expect(updatedManifest.routes).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/files/*', catchAllParam: 'path' })]))
  } finally {
    await server?.stop()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('dev publishes Node and Go updates and rolls back the running application', { timeout: 200_000 }, async () => {
  const root = await project(true)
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
    expect(await (await request(nodeUpdate, '/profiles/me')).json()).toMatchObject({ user: 'new' })

    await writeFile(label, 'export const userLabel =\n')
    await eventually(() => {
      expect(server.stderr()).toMatch(/TypeScript build failed/)
      expect(server.stderr()).toMatch(/TS1109/)
    })
    expect(await (await request(nodeUpdate, '/profiles/me')).json()).toMatchObject({ user: 'new' })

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
      .filter((route: { path: string; method: string }) => /^\/(?:users|profiles)\//.test(route.path) && route.method === 'GET')
      .map((route: { path: string; runtime: string }) => [route.path, route.runtime])
    expect(userGetRoutes).toContainEqual(['/profiles/me', 'node'])
    expect(userGetRoutes).toContainEqual(['/users/:id', 'go'])
    expect(generationManifest.routes.map((route: { path: string; runtime: string; entry?: string }) => [route.path, route.runtime, route.entry]))
      .toContainEqual(['/profiles/me', 'node', expect.any(String)])
    expect(await (await request(gatewayUpdate, '/go-health')).text()).toBe('new-go')
    expect(await (await request(gatewayUpdate, '/profiles/me')).json(), JSON.stringify(generationManifest.routes))
      .toMatchObject({ language: 'typescript', user: 'new' })

    await writeFile(label, "export const userLabel = 'new-again'\n")
    const restoredNode = await server.next()
    expect(restoredNode.gatewayPid).toBe(gatewayUpdate.gatewayPid)
    expect(restoredNode.nodeArtifactId).not.toBe(gatewayUpdate.nodeArtifactId)
    expect(await (await request(restoredNode, '/profiles/me')).json()).toMatchObject({ user: 'new-again' })

    await command(root, 'rollback')
    const rolledBack = await server.next()
    expect(rolledBack.generationId).toBe(gatewayUpdate.generationId)
    expect(rolledBack.nodeArtifactId).toBe(gatewayUpdate.nodeArtifactId)
    const rollbackManifest = JSON.parse(await readFile(join(root, '.polyroute/builds', rolledBack.generationId, 'manifest.json'), 'utf8'))
    expect(rollbackManifest.routes.map((route: { path: string; method: string; runtime: string }) => [route.path, route.method, route.runtime]))
      .toContainEqual(['/profiles/me', 'GET', 'node'])
    expect(await (await request(rolledBack, '/go-health')).text()).toBe('new-go')
    expect(await (await request(rolledBack, '/profiles/me')).json()).toMatchObject({ user: 'new' })

    await command(root, 'rollback')
    const toggled = await server.next()
    expect(toggled.generationId).toBe(restoredNode.generationId)
  } finally {
    if (server) await server.stop()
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

test('serves staged Fastify static assets and restores their prior snapshot on rollback', { timeout: 180_000 }, async () => {
  const root = await project()
  let server: Awaited<ReturnType<typeof serve>> | undefined
  try {
    // The application owns its plugin dependency; do not depend on global CJS search paths.
    const requireFromNodePackage = createRequire(new URL('../../../node/package.json', import.meta.url))
    await mkdir(join(root, 'node_modules/@fastify'), { recursive: true })
    await symlink(dirname(requireFromNodePackage.resolve('@fastify/static/package.json')), join(root, 'node_modules/@fastify/static'), 'junction')
    await mkdir(join(root, 'public'), { recursive: true })
    await writeFile(join(root, 'public', 'guide.txt'), 'guide-v1')
    const configPath = join(root, 'polyroute.config.ts')
    const config = await readFile(configPath, 'utf8')
    const userRoute = join(root, 'src/routes/profiles/me/route.ts')
    await rm(userRoute)
    await mkdir(join(root, 'src/routes/site'), { recursive: true })
    await writeFile(join(root, 'src/routes/site/route.ts'), 'export function GET() { return "isolated" }' + String.fromCharCode(10))
    await writeFile(configPath, config.replace("port: 3000", "port: 3000, plugins: " + JSON.stringify([{ name: "static", module: "@fastify/static", options: { root: "public", prefix: "/assets/" }, routes: [{ id: "public-assets", path: "/assets/*", methods: ["GET"] }], includes: { root: "public" } }])))
    server = await serve(root, 'dev')
    const initial = await server.next()
    const first = await request(initial, '/assets/guide.txt')
    expect(first.status).toBe(200)
    expect(first.headers.get('content-type')).toContain('text/plain')
    expect(await first.text()).toBe('guide-v1')

    await writeFile(join(root, 'public', 'guide.txt'), 'guide-v2')
    const updated = await server.next()
    expect(updated.gatewayPid).toBe(initial.gatewayPid)
    expect(updated.nodePid).not.toBe(initial.nodePid)
    expect(updated.nodeArtifactId).not.toBe(initial.nodeArtifactId)
    expect(await (await request(updated, '/assets/guide.txt')).text()).toBe('guide-v2')

    await command(root, 'rollback')
    const rolledBack = await server.next()
    expect(rolledBack.generationId).toBe(initial.generationId)
    expect(await (await request(rolledBack, '/assets/guide.txt')).text()).toBe('guide-v1')
  } finally {
    if (server) await server.stop()
    await rm(root, { recursive: true, force: true })
  }
})
