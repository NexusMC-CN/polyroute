import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from '../../../../fixtures/node-runtime/src/websocket.js'
import { buildIngress } from '../../src/gateway/ingress.js'

it('matches only the immediate peer against canonical IPv4 and IPv6 networks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-proxy-networks-'))
  try {
    await writeFile(join(root, 'go.mod'), 'module example.com/proxynetworks\n\ngo 1.26.0\n')
    await writeFile(join(root, 'main.go'), await readFile(new URL('../../templates/ingress/main.go', import.meta.url)))
    await writeFile(join(root, 'lifecycle.go'), await readFile(new URL('../../templates/gateway/lifecycle.go', import.meta.url)))
    await writeFile(join(root, 'proxy_test.go'), String.raw`package main
import("net/http/httptest";"testing")
func TestTrustNetworks(t *testing.T){
 for _,raw:=range []string{"null","{}","[123]","[\"*\"]","[\"127.0.0.1/8\"]","[\"2001:db8::1/32\"]","[\"fe80::1%eth0\"]"}{if _,err:=parseTrustedProxies(raw);err==nil{t.Errorf("accepted invalid %s",raw)}}
 cases:=[]struct{network,peer string;trusted bool}{
 {"192.0.2.1/32","127.0.0.1:1234",false},
 {"127.0.0.0/8","127.23.1.4:1234",true},
 {"2001:db8::/32","[2001:db8:abcd::1]:1234",true},
 {"::1","[::1]:1234",true},
 {"::ffff:127.0.0.1/128","127.0.0.1:1234",true},
 }
 for _,c:=range cases{
  proxies,err:=parseTrustedProxies("[\""+c.network+"\"]");if err!=nil{t.Fatal(err)}
  r:=httptest.NewRequest("GET","http://app/",nil);r.RemoteAddr=c.peer
  r.Header.Set("X-Forwarded-For","198.51.100.7");r.Header.Set("X-Forwarded-Proto","https")
  remote,proto,err:=proxySource(r,proxies);if err!=nil{t.Fatal(err)}
  if c.trusted{if remote!="198.51.100.7:0"||proto!="https"{t.Error("trusted peer lost")}}else if remote!=c.peer||proto!="http"{t.Error("untrusted peer forged identity")}
 }
}`)
    const result = await promisify(execFile)('go', ['test', '-count=1', './...'], { cwd: root, windowsHide: true, timeout: 120000 })
    expect(result.stdout).toContain('ok')
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
}, 120000)

it('authenticates target switches, preserves source metadata and pins HTTP/WS streams to their selected backend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-ingress-'))
  const servers: Array<ReturnType<typeof createServer>> = []
  const upgrades: WebSocketServer[] = []
  let child: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined
  let socket: WebSocket | undefined
  let release: (() => void) | undefined
  const abort = new AbortController()
  try {
    async function backend(name: string, trailing = false) {
      const identity = { generationId: name, gatewayArtifactId: 'go-' + name, nodeArtifactId: 'node-' + name, goRegistryId: 'registry-' + name }
      const token = 'target-' + name
      const server = createServer((request, response) => {
        if (request.headers['x-polyroute-ingress-token'] !== token) { response.writeHead(401).end();return }
        if (request.url === '/__polyroute/runtime/ready') { response.setHeader('content-type', 'application/json');response.end(JSON.stringify(identity) + (trailing ? ' trailing' : ''));return }
        if (request.url === '/stream') {
          response.writeHead(200, { 'content-type': 'text/event-stream' });response.write('data: first-' + name + '\n\n')
          release = () => response.end('data: final-' + name + '\n\n');return
        }
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ name, host: request.headers.host, remote: request.headers['x-polyroute-ingress-remote'], url: request.url }))
      })
      const ws = new WebSocketServer({ noServer: true });upgrades.push(ws)
      server.on('upgrade', (request, connection, head) => {
        if (request.headers['x-polyroute-ingress-token'] !== token) { connection.destroy();return }
        ws.handleUpgrade(request, connection, head, accepted => ws.emit('connection', accepted, request))
      })
      ws.on('connection', accepted => accepted.on('message', message => accepted.send(name + ':' + message.toString())))
      servers.push(server);server.listen(0, '127.0.0.1');await once(server, 'listening')
      return { ...identity, token, endpoint: 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port }
    }
    const a = await backend('a'), b = await backend('b'), invalid = await backend('invalid', true)
    const built = await buildIngress(join(root, process.platform === 'win32' ? 'ingress.exe' : 'ingress'))
    child = spawn(built.executablePath, ['--public-addr', '127.0.0.1:0'], { env: { ...process.env, POLYROUTE_INGRESS_CONTROL_TOKEN: 'entry-control', POLYROUTE_INGRESS_TARGET: JSON.stringify(a) }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    closed = once(child, 'exit');let stderr = '';child.stderr!.on('data', chunk => { stderr += chunk })
    const lines = createInterface({ input: child.stdout! })
    const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw new Error(stderr) })]) as [string]
    const startup = JSON.parse(line) as { publicAddress: string; controlAddress: string }
    const base = 'http://' + startup.publicAddress
    const control = 'http://' + startup.controlAddress + '/__polyroute/control/reload'
    const change = (target: unknown, token = 'entry-control') => fetch(control, { method: 'POST', headers: { 'x-polyroute-control-token': token, 'content-type': 'application/json' }, body: JSON.stringify(target), signal: AbortSignal.timeout(5000) })
    for (const [target, token, status] of [[b, 'wrong', 401], [{ ...b, endpoint: 'http://example.com' }, 'entry-control', 400], [{ ...b, nodeArtifactId: 'mismatch' }, 'entry-control', 502], [invalid, 'entry-control', 502]] as const) {
      const response = await change(target, token);expect(response.status).toBe(status);await response.text()
    }
    const source = await new Promise<{ name: string; host: string; remote: string; url: string }>((resolve, reject) => {
      const req = request(base + '/source?encoded=%2F', { headers: { host: 'public.example.test', 'x-polyroute-ingress-token': 'forged', 'x-polyroute-ingress-remote': '203.0.113.99:1234' }, signal: AbortSignal.timeout(5000) }, response => {
        let body = '';response.setEncoding('utf8');response.on('data', chunk => { body += chunk });response.on('end', () => { try { resolve(JSON.parse(body)) } catch(error) { reject(error) } });response.on('error', reject)
      });req.on('error', reject);req.end()
    })
    expect(source.name).toBe('a');expect(source.host).toBe('public.example.test');expect(source.remote).toMatch(/^127\.0\.0\.1:[0-9]+$/)
    expect(source.url).toBe('/source?encoded=%2F')
    expect((await fetch(base + '/__polyroute/runtime/ready')).status).toBe(400)
    const stream = await fetch(base + '/stream', { signal: abort.signal })
    const reader = stream.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first-a\n\n')
    socket = new WebSocket(base.replace('http:', 'ws:') + '/socket', { handshakeTimeout: 5000 })
    socket.on('error', () => undefined);await once(socket, 'open')
    const switched = await change(b);expect(switched.status).toBe(200);await switched.text()
    expect((await (await fetch(base + '/fresh')).json() as { name: string }).name).toBe('b')
    const message = once(socket, 'message');socket.send('pinned');expect((await message)[0].toString()).toBe('a:pinned')
    release!()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: final-a\n\n')
    expect((await reader.read()).done).toBe(true)
  } finally {
    abort.abort();release?.();socket?.terminate()
    if (child?.exitCode === null) child.kill();await closed
    for (const ws of upgrades) for (const client of ws.clients) client.terminate()
    for (const server of servers) { server.closeAllConnections();await new Promise<void>(resolve => server.close(() => resolve())) }
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 120000)
