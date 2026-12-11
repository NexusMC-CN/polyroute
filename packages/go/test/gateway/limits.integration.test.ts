import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { buildGateway, createGoHandlerKey } from '../../src/gateway/generate.js'

const fixture = fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url))

function chunked(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)) })
    req.on('error', reject)
    req.write('x'.repeat(64))
    req.end()
  })
}

it('applies configured body limits and deadlines to both Go handlers and Node proxy requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-limits-'))
  const node = createServer((req, res) => {
    req.on('error', () => undefined)
    if (req.url === '/__polyroute/ready') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ generationId: 'limits-test', nodeArtifactId: 'node-test' }))
    } else if (req.url === '/slow') {
      const timer = setTimeout(() => res.end('too late'), 2000)
      res.on('close', () => clearTimeout(timer))
    } else {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => res.end(Buffer.concat(chunks)))
    }
  })
  node.listen(0, '127.0.0.1')
  await once(node, 'listening')
  let child: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined
  try {
    await cp(fixture, root, { recursive: true })
    const sourcePath = 'src/routes/users/[id]/route.go'
    await writeFile(join(root, sourcePath), [
      'package usersapi', 'import ("net/http"; "io")',
      'func POST(w http.ResponseWriter, r *http.Request) { b, err := io.ReadAll(r.Body); if err != nil { w.WriteHeader(413); return }; _, _ = w.Write(b) }',
      'func GET(w http.ResponseWriter, r *http.Request) { <-r.Context().Done(); http.Error(w, "deadline", 504) }',
    ].join('\n'))
    const routes = ['GET', 'POST'].map(method => ({
      id: 'go.limits', sourcePath, path: '/go', method, handlerExport: method, handlerKey: createGoHandlerKey('go.limits', method),
    }))
    const built = await buildGateway({
      projectRoot: root, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway'), routes,
      gateway: { maxRequestBodyBytes: 32, requestTimeoutMs: 200 },
    })
    expect(await readdir(join(root, 'polyroute_generated/staging'))).toEqual([])
    const manifestPath = join(root, 'manifest.json')
    await writeFile(manifestPath, JSON.stringify({
      manifestVersion: 1, generationId: 'limits-test', nodeArtifactId: 'node-test',
      gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId,
      routes: [
        ...routes.map(({ id, path, method, handlerKey }) => ({ id, path, method, handlerKey, source: sourcePath, language: 'go', runtime: 'go' })),
        { id: 'node.echo', path: '/node', method: 'POST', source: 'node.ts', language: 'typescript', runtime: 'node', entry: 'echo.mjs', exportName: 'handler' },
      ],
    }))
    child = spawn(built.executablePath, [
      '--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0',
      '--control-token', 'limits-control', '--node-endpoint', 'http://127.0.0.1:' + (node.address() as { port: number }).port, '--node-token', 'limits-node',
    ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr!.on('data', chunk => { stderr += chunk })
    closed = once(child, 'close')
    const [line] = await Promise.race([once(child.stdout!, 'data'), closed.then(() => { throw new Error(stderr) })]) as [Buffer]
    const base = 'http://' + (JSON.parse(line.toString()) as { publicAddress: string }).publicAddress
    for (const path of ['/go', '/node']) {
      const small = await fetch(base + path, { method: 'POST', body: 'small' })
      expect(small.status).toBe(200)
      expect(await small.text()).toBe('small')
      const large = await fetch(base + path, { method: 'POST', body: 'x'.repeat(64) })
      expect(large.status).toBe(413)
      await large.text()
      expect(await chunked(base + path)).toBe(413)
    }
    const goTimeout = await fetch(base + '/go', { signal: AbortSignal.timeout(1800) })
    expect(goTimeout.status).toBe(504)
    await goTimeout.text()
    const nodeTimeout = await fetch(base + '/slow', { signal: AbortSignal.timeout(1800) })
    expect(nodeTimeout.status).toBe(503)
    await nodeTimeout.text()
  } finally {
    child?.kill()
    await closed
    await new Promise<void>(resolve => node.close(() => resolve()))
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120000)
