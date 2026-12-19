import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, cp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { parseGatewayStartup } from '@nexusmc-cn/polyroute-shared'
import { buildGateway } from '../../src/index.js'
import { withFixtureCopy } from '../poc/bridge/support.js'
const execute = promisify(execFile)

it('uses the formal ReScript binding and real application Protobuf through the generated v2 Gateway', async () => {
  await withFixtureCopy(async directory => {
    let npm = ''
    for (const candidate of [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')]) {
      try { await access(candidate); npm = candidate; break } catch {}
    }
    if (!npm) throw new Error('npm CLI is required for the real application codec test')
    await execute(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: directory, windowsHide: true, timeout: 120000 })
    for (const name of ['PolyRoute.res', 'PolyRouteGo.res']) await cp(fileURLToPath(new URL('../../../rescript/bindings/' + name, import.meta.url)), join(directory, 'src', name))
    await writeFile(join(directory, 'src/productioncodec.js'), [
      'import protobuf from "protobufjs"; import {fileURLToPath} from "node:url"',
      'const schema=protobuf.loadSync(fileURLToPath(new URL("./schema/quote.proto",import.meta.url))); const Request=schema.lookupType("bridgepoc.QuoteRequest"), Response=schema.lookupType("bridgepoc.QuoteResponse")',
      'export const encode=()=>Request.encode(Request.fromObject({accountId:"9223372036854775807",quantity:2,attachment:Uint8Array.of(0,255,1),detail:{currency:"CNY",components:[1,2,3]}})).finish()',
      'export const decode=bytes=>Response.toObject(Response.decode(bytes),{longs:String,bytes:Array})',
    ].join(String.fromCharCode(10)))
    await writeFile(join(directory, 'src/Production.res'), [
      '@module("./productioncodec.js") external encode: unit => PolyRouteGo.bytes = "encode"',
      '@module("./productioncodec.js") external decode: PolyRouteGo.bytes => JSON.t = "decode"',
      '@val @scope("JSON") external parseJson: string => JSON.t = "parse"',
      'type result = {json: JSON.t, quote: JSON.t, bytes: array<int>, malformedRejected: bool}',
      'let run = async (client: PolyRouteGo.t) => {',
      ' let json = await client->PolyRouteGo.callJson("pricing.json", parseJson(`{"accountId":"9223372036854775807","quantity":2,"attachment":[0,255,1]}`))',
      ' let returned = await client->PolyRouteGo.callBytes("pricing.protobuf", encode())',
      ' let malformedRejected = try {let _ = await client->PolyRouteGo.callBytes("pricing.protobuf", PolyRouteGo.bytes([128])); false} catch {| _ => true}',
      ' let bytes = await client->PolyRouteGo.callBytes("echo.bytes", PolyRouteGo.bytes([0,255]))',
      ' {json,quote:decode(returned),bytes:[bytes->PolyRouteGo.byteAt(0),bytes->PolyRouteGo.byteAt(1)],malformedRejected}',
      '}',
    ].join(String.fromCharCode(10)))
    await execute(process.execPath, [join(directory, 'node_modules/rescript/cli/rescript.js'), 'build'], { cwd: directory, windowsHide: true, timeout: 60000 })
    const before = await Promise.all(['go.mod', 'go.sum'].map(name => readFile(join(directory, name))))
    const built = await buildGateway({ projectRoot: directory, routes: [], gateway: { bridge: { operations: [
      { operation: 'pricing.json', mode: 'json', package: 'example.com/bridgepoc/src/service', function: 'QuoteJSON' },
      { operation: 'pricing.protobuf', mode: 'bytes', package: 'example.com/bridgepoc/src/service', function: 'Quote' },
      { operation: 'echo.bytes', mode: 'bytes', package: 'example.com/bridgepoc/src/service', function: 'Echo' },
    ] } }, outputPath: join(directory, process.platform === 'win32' ? 'production.exe' : 'production') })
    expect(await Promise.all(['go.mod', 'go.sum'].map(name => readFile(join(directory, name))))).toEqual(before)
    const manifest = join(directory, 'production.json')
    await writeFile(manifest, JSON.stringify({ manifestVersion: 1, generationId: 'codec-generation', nodeArtifactId: 'unused', gatewayArtifactId: built.gatewayArtifactId, goRegistryId: built.goRegistryId, routes: [] }))
    const token = 'private-codec-bridge-token'
    const child = spawn(built.executablePath, ['--manifest', manifest, '--build-root', directory, '--bootstrap', '--control-addr', '127.0.0.1:0', '--control-token', 'codec-control-token', '--node-token', 'codec-node-token'], { cwd: directory, env: { ...process.env, POLYROUTE_BRIDGE_TOKEN: token }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let diagnostic = ''; child.stderr!.on('data', chunk => { diagnostic += chunk })
    const closed = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => resolve()) })
    const lines = createInterface({ input: child.stdout! })
    let startupTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw new Error(diagnostic || 'Generated codec Gateway exited') }), new Promise<never>((_, reject) => { startupTimer = setTimeout(() => reject(new Error('Generated codec Gateway startup timeout')), 5000) })]) as [string]
      clearTimeout(startupTimer)
      const connection = parseGatewayStartup(JSON.parse(line), token).bridge!
      const entry = pathToFileURL(fileURLToPath(new URL('../../../node/dist/index.js', import.meta.url))).href
      const caller = pathToFileURL(join(directory, 'src/Production.res.mjs')).href
      const script = 'const {createGoBridgeClient}=await import(' + JSON.stringify(entry) + '); const connection=JSON.parse(process.env.POLYROUTE_TEST_CODEC_CONNECTION);delete process.env.POLYROUTE_TEST_CODEC_CONNECTION;const client=await createGoBridgeClient(connection);try { console.log(JSON.stringify(await (await import(' + JSON.stringify(caller) + ')).run(client))) } finally {await client.close()}'
      const result = await execute(process.execPath, ['--input-type=module', '-e', script], { cwd: directory, env: { ...process.env, POLYROUTE_TEST_CODEC_CONNECTION: JSON.stringify(connection) }, windowsHide: true, timeout: 15000 })
      expect(JSON.parse(result.stdout.trim())).toEqual({
        json: { accountId: '9223372036854775807', totalMinor: '250', attachment: [0,255,1] },
        quote: { accountId: '9223372036854775807', totalMinor: '250', attachment: [0,255,1], detail: { currency: 'CNY', components: [1,2,3] } },
        bytes: [0,255], malformedRejected: true,
      })
    } finally {
      clearTimeout(startupTimer); lines.close(); child.kill()
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000)
      try { await closed } finally { clearTimeout(kill) }
    }
  })
}, 120000)
