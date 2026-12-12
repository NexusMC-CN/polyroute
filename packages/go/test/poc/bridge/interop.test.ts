import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { connectBridge } from '../../../../../fixtures/bridge-ipc/src/bridge/client.js'
import { prepareFixture, type PreparedFixture, type FixtureServer } from './support.js'

const execute = promisify(execFile)
let fixture: PreparedFixture, server: FixtureServer, protobuf: any, schema: any
beforeAll(async () => {
  fixture = await prepareFixture(); server = await fixture.start()
  protobuf = createRequire(join(fixture.directory, 'package.json'))('protobufjs')
  const contents = await readFile(join(fixture.directory, 'src/schema/quote.proto'), 'utf8').catch(() => undefined)
  if (contents) schema = protobuf.parse(contents).root
}, 120000)
afterAll(async () => { await fixture?.close() })

it('runs equivalent JSON and Protobuf quote calculations with decimal-string int64 and raw byte values', async () => {
  const client = await connectBridge(server.connection)
  const input = { accountId: '9223372036854775807', quantity: 2, attachment: [0, 255, 7] }
  try {
    expect(await client.callJson('pricing.json', input)).toEqual({ accountId: input.accountId, totalMinor: '250', attachment: [0, 255, 7] })
    await expect(client.callJson('pricing.json', { ...input, attachment: [256] })).rejects.toMatchObject({ kind: 'input' })
    await expect(client.callJson('pricing.json', { ...input, accountId: '9223372036854775808' })).rejects.toMatchObject({ kind: 'input' })
    const Request = schema.lookupType('bridgepoc.QuoteRequest'), Response = schema.lookupType('bridgepoc.QuoteResponse')
    const result = Response.toObject(Response.decode(await client.callBytes('pricing.quote', Request.encode(Request.fromObject(input)).finish())), { longs: String, bytes: Array })
    expect(result).toMatchObject({ accountId: input.accountId, totalMinor: '250', attachment: [0, 255, 7] })
  } finally { await client.close() }
})

it('builds equivalent application codec workloads and reports each actual encoded payload size', async () => {
  const module = await import('../../../../../scripts/bridge/quote.mjs').catch(() => undefined)
  expect(module, 'the equivalent application codec benchmark must exist').toBeDefined()
  const codecs = module!.quoteCodecs(schema, 3)
  for (const codec of codecs) {
    const encoded = codec.encode()
    expect(codec.decode(encoded)).toEqual({ accountId: '9223372036854775807', quantity: 2, attachment: [7, 7, 7] })
    expect(codec.requestBytes).toBe(encoded.length)
  }
  expect(codecs[0].requestBytes).toBeGreaterThan(codecs[1].requestBytes)
  expect(() => module!.quoteCodecs(schema, 524288)).toThrow()
})

it('uses the application npm Protobuf package and Go library across an opaque bytes bridge', async () => {
  expect(schema, 'the application Protobuf fixture must exist').toBeDefined()
  const Request = schema.lookupType('bridgepoc.QuoteRequest'), Response = schema.lookupType('bridgepoc.QuoteResponse')
  const client = await connectBridge(server.connection)
  try {
    const encoded = Request.encode(Request.fromObject({ accountId: '9223372036854775807', quantity: 2, attachment: Uint8Array.of(0, 255), detail: { currency: 'CNY', components: [1, 2] } })).finish()
    const returned = await client.callBytes('pricing.quote', encoded)
    expect(Response.toObject(Response.decode(returned), { longs: String, bytes: Array })).toMatchObject({ accountId: '9223372036854775807', totalMinor: '250', attachment: [0, 255], detail: { currency: 'CNY', components: [1, 2] } })
  } finally { await client.close() }
})

it('keeps application decoder errors separate from Bridge protocol failures', async () => {
  expect(schema).toBeDefined()
  const client = await connectBridge(server.connection)
  try {
    await expect(client.callBytes('pricing.quote', Uint8Array.of(255))).rejects.toMatchObject({ kind: 'input' })
    const echoed = await client.callBytes('echo.bytes', Uint8Array.of(255))
    expect(() => schema.lookupType('bridgepoc.QuoteResponse').decode(echoed)).toThrow()
    expect(await client.callJson('echo.json', { alive: true })).toEqual({ alive: true })
  } finally { await client.close() }
})

it('compiles real ReScript bindings and invokes JSON bytes cancellation and Protobuf through the same client', async () => {
  const bindings = await readFile(join(fixture.directory, 'src/Bindings.res'), 'utf8').catch(() => undefined)
  expect(bindings, 'real ReScript IPC bindings must exist').toBeDefined()
  await fixture.compileBridge()
  await execute(process.execPath, [join(fixture.directory, 'node_modules/rescript/cli/rescript.js'), 'build'], { cwd: fixture.directory, windowsHide: true, timeout: 30000 })
  const smoke = await import(pathToFileURL(join(fixture.directory, 'src/Smoke.res.mjs')).href)
  const result = await smoke.run(server.connection)
  expect(result).toMatchObject({ json: { language: 'rescript' }, bytes: [0, 255], cancelled: true, quote: { accountId: '9223372036854775807', totalMinor: '250', attachment: [0, 255] } })
}, 60000)
