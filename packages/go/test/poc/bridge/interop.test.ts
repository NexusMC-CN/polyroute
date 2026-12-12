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
