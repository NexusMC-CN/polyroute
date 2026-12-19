import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { cpus, platform, release, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const repository = fileURLToPath(new URL('../../', import.meta.url))
const flags = Object.fromEntries(process.argv.slice(2).map(value => {
  const [key, ...parts] = value.replace(/^--/, '').split('=')
  return [key, parts.length ? parts.join('=') : true]
}))
const smoke = Boolean(flags.smoke)
const settings = {
  concurrency: String(flags.concurrencies ?? (smoke ? '16' : '64,256,512')).split(',').map(Number),
  trials: Number(flags.trials ?? (smoke ? 1 : 3)),
  durationMs: Number(flags['duration-ms'] ?? (smoke ? 500 : 3000)),
  warmupMs: Number(flags['warmup-ms'] ?? (smoke ? 250 : 1000)),
}
for (const value of [...settings.concurrency, settings.trials, settings.durationMs, settings.warmupMs]) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Benchmark limits must be positive integers')
}
if (settings.concurrency.some(value => value > 1024) || settings.trials > 10 || settings.durationMs > 60000 || settings.warmupMs > 60000) {
  throw new Error('Benchmark limit exceeded')
}
const output = resolve(repository, String(flags.output ?? '.codex/gateway-pool-results.json'))
const directory = await mkdtemp(join(tmpdir(), 'polyroute-pool-benchmark-'))
const requireNode = createRequire(join(repository, 'packages/node/package.json'))
const Fastify = requireNode('fastify')
const processes = []
let app
const report = {
  recordedAt: new Date().toISOString(), settings,
  machine: { node: process.version, platform: platform(), release: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length },
  sourceCommit: (await execute('git', ['rev-parse', 'HEAD'], { cwd: repository, windowsHide: true })).stdout.trim(),
  sourceStatus: (await execute('git', ['status', '--porcelain'], { cwd: repository, windowsHide: true })).stdout.trim(),
  go: (await execute('go', ['version'], { windowsHide: true })).stdout.trim(),
  notes: [
    'Local same-host comparison, not a rerun of the ECS two-machine workload.',
    'One real Fastify process checks the same benchmark Bearer token and returns the same profile in both variants; no optional Fastify plugin is installed. Absolute throughput is not comparable to the prior JWT-plugin workload.',
    'Full generated Gateway binaries differ only in MaxIdleConnsPerHost (2/512). All other proxy fixes are present in both.',
    'Closed-loop independent Go load generator uses HTTP/1.1 keepalive, ramps initial clients at 2ms each, and keeps one transport through warmup and measurement. Client MaxConnsPerHost equals concurrency in both variants. Latency includes queueing and reading the body.',
    'Both private template copies include identical httptrace GotConn counters. Upstream reuse is reused GotConn / all GotConn; accepted backend TCP connections are measured independently.',
    'Each row follows a warmup. Trial order alternates to reduce fixed ordering bias. No Bridge calls in this isolating workload.',
    'Transport/status failures remain in the report; only content mismatches invalidate a run. Successful latency excludes failed requests.',
  ], rows: [],
}

try {
  const buildRoot = join(directory, 'application')
  await mkdir(buildRoot)
  await writeFile(join(buildRoot, 'go.mod'), 'module example.com/poolbenchmark\n\ngo 1.26.0\n')
  const manifestPath = join(buildRoot, 'manifest.json')
  app = Fastify()
  let accepted = 0
  app.server.on('connection', () => { accepted++ })
  const token = createHash('sha256').update('local-repeatable-pool-benchmark-token').digest('hex')
  app.get('/__polyroute/ready', async () => ({ generationId: 'benchmark', nodeArtifactId: 'benchmark-node' }))
  app.get('/profile', { onRequest: async (request, reply) => { if (request.headers.authorization !== 'Bearer ' + token) return reply.code(401).send() } }, async () => ({ id: 'alice', role: 'reader' }))
  const endpoint = await app.listen({ host: '127.0.0.1', port: 0 })
  const executable = join(directory, process.platform === 'win32' ? 'client.exe' : 'client')
  await execute('go', ['build', '-o', executable, fileURLToPath(new URL('client.go', import.meta.url))], { windowsHide: true, timeout: 120000 })

  const variants = []
  const snapshot = join(directory, 'generator-snapshot')
  await mkdir(snapshot)
  await cp(join(repository, 'packages/go/dist'), join(snapshot, 'dist'), { recursive: true })
  await cp(join(repository, 'packages/go/templates'), join(snapshot, 'templates'), { recursive: true })
  const templateSource = (await readFile(join(snapshot, 'templates/gateway/main.go'), 'utf8')).replaceAll('\r\n', '\n')
  report.gatewayTemplateSha256 = createHash('sha256').update(templateSource).digest('hex')
  for (const pool of [2, 512]) {
    // Clone the production generator and templates into a private package scope.
    // This never mutates the repository or races another build's source inputs.
    const toolchain = join(directory, 'toolchain-' + pool)
    await mkdir(toolchain)
    await cp(join(snapshot, 'dist'), join(toolchain, 'dist'), { recursive: true })
    await cp(join(snapshot, 'templates'), join(toolchain, 'templates'), { recursive: true })
    await writeFile(join(toolchain, 'package.json'), '{"type":"module"}')
    await mkdir(join(toolchain, 'node_modules/@nexusmc-cn'), { recursive: true })
    await symlink(join(repository, 'packages/core'), join(toolchain, 'node_modules/@nexusmc-cn/polyroute-core'), process.platform === 'win32' ? 'junction' : 'dir')
    const templatePath = join(toolchain, 'templates/gateway/main.go')
    const source = templateSource
    if (!/MaxIdleConnsPerHost:\s*512/.test(source)) throw new Error('Production per-host pool changed; update the controlled A/B substitution')
    let measured = source.replace(/MaxIdleConnsPerHost:\s*512/, 'MaxIdleConnsPerHost: ' + pool)
      .replace('"net/http/httputil"', '"net/http/httputil"\n"net/http/httptrace"')
      .replace('func proxyNode(', 'var benchmarkNew, benchmarkReused atomic.Int64\n\nfunc proxyNode(')
      .replace('endpoint, _ := url.Parse(current.nodeEndpoint)', `r = r.WithContext(httptrace.WithClientTrace(r.Context(), &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { if info.Reused { benchmarkReused.Add(1) } else { benchmarkNew.Add(1) } }}))\n\tendpoint, _ := url.Parse(current.nodeEndpoint)`)
      .replace('func dispatchGateway(current *runtimeState) http.Handler {\n\treturn http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {', `func dispatchGateway(current *runtimeState) http.Handler {\n\treturn http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {\nif r.URL.Path == "/__pool/stats" { _ = json.NewEncoder(w).Encode(map[string]int64{"new": benchmarkNew.Load(), "reused": benchmarkReused.Load()}); return }`)
    if (!measured.includes('if r.URL.Path == "/__pool/stats"')) throw new Error('Gateway benchmark instrumentation did not match')
    await writeFile(templatePath, measured)
    const { buildGateway } = await import(pathToFileURL(join(toolchain, 'dist/index.js')).href)
    const built = await buildGateway({ projectRoot: buildRoot, routes: [], outputPath: join(directory, 'gateway-' + pool + (process.platform === 'win32' ? '.exe' : '')) })
    const routes = [{ id: 'profile', source: 'application.mjs', path: '/profile', method: 'GET', language: 'plugin', runtime: 'node', pluginName: 'profile' }]
    await writeFile(manifestPath, JSON.stringify({ manifestVersion: 1, generationId: 'benchmark', nodeArtifactId: 'benchmark-node', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes }))
    const variantManifest = join(buildRoot, 'manifest-' + pool + '.json')
    await cp(manifestPath, variantManifest)
    const child = spawn(built.executablePath, ['--manifest', variantManifest, '--build-root', buildRoot, '--public-addr', '127.0.0.1:0', '--control-token', 'benchmark-control', '--node-endpoint', endpoint, '--node-token', 'benchmark-node-token'], { cwd: buildRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const closed = once(child, 'close')
    processes.push({ child, closed })
    const lines = createInterface({ input: child.stdout })
    let stderr = ''
    child.stderr.on('data', value => { stderr += value })
    try {
      const [line] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(20000) }), closed.then(() => { throw new Error(stderr || 'Gateway exited') })])
      const startup = JSON.parse(line)
      variants.push({ pool, url: 'http://' + startup.publicAddress })
    } finally { lines.close() }
  }
  for (let trial = 1; trial <= settings.trials; trial++) {
    for (const concurrency of settings.concurrency) {
      const order = trial % 2 === 1 ? variants : [...variants].reverse()
      for (const variant of order) {
        const client = spawn(executable, ['--url', variant.url, '--token', token, '--concurrency', String(concurrency), '--duration', settings.durationMs + 'ms', '--warmup', settings.warmupMs + 'ms'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
        const clientClosed = once(client, 'close')
        processes.push({ child: client, closed: clientClosed })
        const lines = createInterface({ input: client.stdout })
        const iterator = lines[Symbol.asyncIterator]()
        let diagnostics = ''
        client.stderr.on('data', value => { diagnostics += value })
        const next = async () => {
          let timer
          try {
            const result = await Promise.race([iterator.next(), clientClosed.then(() => { throw new Error(diagnostics || 'Load generator exited') }),
              new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Load generator report timeout')), settings.warmupMs + settings.durationMs + concurrency * 2 + 15000) })])
            if (result.done) throw new Error('Missing load generator report')
            return JSON.parse(result.value)
          } finally { clearTimeout(timer) }
        }
        const warmup = await next()
        if (warmup.phase !== 'ready') throw new Error('Invalid load generator handshake')
        if (warmup.contentMismatches) throw new Error('Warmup response content mismatch')
        const before = await (await fetch(variant.url + '/__pool/stats', { signal: AbortSignal.timeout(5000) })).json()
        const began = accepted
        const delay = monitorEventLoopDelay({ resolution: 10 })
        delay.enable()
        const utilization = performance.eventLoopUtilization()
        client.stdin.end('start\n')
        const result = await next()
        await clientClosed
        lines.close()
        delay.disable()
        const after = await (await fetch(variant.url + '/__pool/stats', { signal: AbortSignal.timeout(5000) })).json()
        const connections = accepted - began
        const upstreamNew = after.new - before.new, upstreamReused = after.reused - before.reused
        const row = { trial, concurrency, pool: variant.pool, ...result, upstreamConnections: connections,
          warmupFailures: warmup.warmupFailures,
          upstreamNew, upstreamReused,
          upstreamReuseFraction: upstreamNew + upstreamReused ? upstreamReused / (upstreamNew + upstreamReused) : null,
          eventLoopP99Ms: delay.percentile(99) / 1e6, eventLoopUtilization: performance.eventLoopUtilization(utilization).utilization }
        report.rows.push(row)
        await mkdir(dirname(output), { recursive: true })
        await writeFile(output, JSON.stringify(report, null, 2) + '\n')
        process.stdout.write(JSON.stringify(row) + '\n')
        if (result.failureKinds['content-mismatch']) throw new Error('Benchmark response content mismatch')
      }
    }
  }
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, JSON.stringify(report, null, 2) + '\n')
  process.stdout.write('Saved ' + output + '\n')
} finally {
  for (const { child } of processes) child.kill()
  await Promise.all(processes.map(({ closed }) => closed))
  await app?.close()
  await rm(directory, { recursive: true, force: true, maxRetries: 3 })
}
