import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { buildGateway, createGoHandlerKey } from '../../src/gateway/generate.js'

// Catches killing the Gateway as soon as Serve returns, missing authentication,
// and relying on http.Server.Close to close hijacked connections.
it.each(['direct', 'bootstrap'])('drains ordinary requests and bounds open streams during %s Gateway shutdown', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-drain-'))
  const sourcePath = 'src/routes/route.go'
  const node = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ generationId: 'drain', nodeArtifactId: 'node' }))
  })
  node.listen(0, '127.0.0.1')
  await once(node, 'listening')
  const nodeEndpoint = 'http://127.0.0.1:' + (node.address() as import('node:net').AddressInfo).port
  let child: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined
  let upgraded: import('node:net').Socket | undefined
  const controller = new AbortController()
  try {
    await mkdir(join(root, 'src/routes'), { recursive: true })
    await writeFile(join(root, 'go.mod'), 'module example.com/drain\n\ngo 1.26.0\n')
    await writeFile(join(root, sourcePath), `package routes
import ("fmt"; "net/http"; "os"; "time")
func GET(w http.ResponseWriter,r *http.Request) {
 switch r.PathValue("kind") {
 case "slow":
  if err:=os.WriteFile("entered",[]byte("yes"),0600);err!=nil{panic(err)}
  for {if _,err:=os.Stat("release");err==nil{fmt.Fprint(w,"completed");return};select{case <-r.Context().Done():return;case <-time.After(5*time.Millisecond):}}
 case "events":
  w.Header().Set("Content-Type","text/event-stream");fmt.Fprint(w,"data: alive\\n\\n");if http.NewResponseController(w).Flush()!=nil{return};<-r.Context().Done()
 case "socket":
  c,b,err:=http.NewResponseController(w).Hijack();if err!=nil{return};fmt.Fprint(b,"HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: test\\r\\n\\r\\n");b.Flush();var one [1]byte;c.Read(one[:]);c.Close()
 default:fmt.Fprint(w,"ready")
 }
}`)
    const routes = [{ id: 'go.drain', path: '/:kind', method: 'GET', sourcePath, handlerKey: createGoHandlerKey('go.drain', 'GET'), handlerExport: 'GET' }]
    const built = await buildGateway({ projectRoot: root, routes, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway') })
    const manifestPath = join(root, 'manifest.json')
    const identity = { generationId: 'drain', nodeArtifactId: 'node', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId }
    await writeFile(manifestPath, JSON.stringify({ manifestVersion: 1, ...identity, routes: routes.map(({ sourcePath, handlerExport: _, ...route }) => ({ ...route, source: sourcePath, runtime: 'go', language: 'go' })) }))
    child = spawn(built.executablePath, ['--manifest', manifestPath, '--build-root', root, '--public-addr', '127.0.0.1:0', '--control-token', 'drain-control', '--node-token', 'drain-node', '--node-endpoint', nodeEndpoint, ...(mode === 'bootstrap' ? ['--bootstrap'] : [])], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr!.on('data', chunk => { stderr += chunk })
    closed = once(child, 'exit')
    const lines = createInterface({ input: child.stdout! })
    const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw new Error(stderr) })]) as [string]
    let startup = JSON.parse(line) as { controlAddress: string; publicAddress: string }
    const headers = { 'x-polyroute-control-token': 'drain-control' }
    const control = 'http://' + startup.controlAddress
    if (mode === 'bootstrap') {
      const activated = await fetch(control + '/__polyroute/control/activate', { method: 'POST', headers, body: JSON.stringify({ ...identity, manifestPath: 'manifest.json', nodeEndpoint, nodeToken: 'drain-node', publicAddress: '127.0.0.1:0' }), signal: AbortSignal.timeout(5000) })
      expect(activated.status).toBe(200)
      startup = await activated.json() as typeof startup
    }
    const base = 'http://' + startup.publicAddress
    const shutdown = control + '/__polyroute/control/shutdown'
    const denied = await fetch(shutdown, { method: 'POST', headers: { 'x-polyroute-control-token': 'wrong' } })
    expect(denied.status).toBe(401)
    await denied.text()
    const wrongMethod = await fetch(shutdown, { headers })
    expect(wrongMethod.status).toBe(405)
    await wrongMethod.text()
    const publicAttempt = await fetch(base + '/__polyroute/control/shutdown', { method: 'POST', headers })
    expect(publicAttempt.status).toBe(400)
    await publicAttempt.text()
    const events = await fetch(base + '/events', { signal: controller.signal })
    const reader = events.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: alive\n\n')
    upgraded = await new Promise<import('node:net').Socket>((resolve, reject) => {
      const req = request(base + '/socket', { headers: { connection: 'Upgrade', upgrade: 'test' } })
      req.on('upgrade', (_response, socket) => resolve(socket))
      req.on('response', response => { response.resume(); reject(new Error('Upgrade rejected: ' + response.statusCode)) })
      req.on('error', reject);req.end()
    })
    upgraded.resume()
    const upgradeClosed = once(upgraded, 'close')
    const slow = fetch(base + '/slow', { signal: AbortSignal.timeout(5000) }).then(response => response.text())
    await vi.waitFor(async () => expect(await readFile(join(root, 'entered'), 'utf8')).toBe('yes'))
    const started = Date.now()
    const stopped = await fetch(shutdown, { method: 'POST', headers, signal: AbortSignal.timeout(5000) })
    expect(stopped.status).toBe(200)
    expect(await stopped.json()).toEqual({ ok: true })
    await writeFile(join(root, 'release'), 'yes')
    expect(await slow).toBe('completed')
    await Promise.all([closed, upgradeClosed])
    expect(child.exitCode, stderr).toBe(0)
    expect(Date.now() - started).toBeLessThan(4000)
    expect(await reader.read().then(value => value.done, () => true)).toBe(true)
  } finally {
    controller.abort();upgraded?.destroy()
    if (child?.exitCode === null) child.kill()
    await closed
    node.closeAllConnections()
    await new Promise<void>(resolve => node.close(() => resolve()))
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 120000)
