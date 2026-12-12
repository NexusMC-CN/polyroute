import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildGateway } from '../../src/index.js'
import { connectIpcGoBridge } from '../../../node/src/bridge/ipc/client.js'
import { bridgeFixture, startBuiltGateway } from '../support/bridge.js'

it('isolates errors and bounds JSON/bytes operation results through the generated private v2 registry', async ({ onTestFinished }) => {
  const root = await bridgeFixture()
  await appendFile(join(root, 'service/internal/pricing/pricing.go'), [
    '', 'func Panic(ctx context.Context, input []byte) ([]byte,error) { panic("private details") }',
    'func InvalidJSON(ctx context.Context, input []byte) ([]byte,error) { return []byte("{bad"),nil }',
    'func UnsafeNumber(ctx context.Context, input []byte) ([]byte,error) { return []byte("9007199254740992"),nil }',
    'func Large(ctx context.Context, input []byte) ([]byte,error) { return make([]byte,1048577),nil }',
  ].join('\n'))
  const operations = [
    ['echo', 'bytes', 'EchoBytes'], ['panic', 'bytes', 'Panic'], ['invalid', 'json', 'InvalidJSON'],
    ['unsafe', 'json', 'UnsafeNumber'], ['large', 'bytes', 'Large'],
  ].map(([operation, mode, fn]) => ({ operation: 'test.' + operation, mode: mode as 'json' | 'bytes', package: 'example.com/bridge/service/internal/pricing', function: fn! }))
  const built = await buildGateway({ projectRoot: root, routes: [], outputPath: join(root, 'gateway.exe'), gateway: { bridge: { operations } } })
  const { startup } = await startBuiltGateway(root, built, 'private-bridge-token', true)
  expect(startup.publicAddress).toBe('')
  const client = await connectIpcGoBridge({ ...startup.bridge, token: 'private-bridge-token', gatewayArtifactId: built.gatewayArtifactId })
  onTestFinished(() => client.close())
  await expect(client.callBytes('test.panic', new Uint8Array())).rejects.toMatchObject({ kind: 'business', code: 'HANDLER' })
  for (const operation of ['test.invalid', 'test.unsafe']) await expect(client.callJson(operation, {})).rejects.toMatchObject({ kind: 'business', code: 'RESULT' })
  await expect(client.callBytes('test.large', new Uint8Array())).rejects.toMatchObject({ kind: 'business', code: 'RESULT' })
  await expect(client.callBytes('test.missing', new Uint8Array())).rejects.toMatchObject({ kind: 'input', code: 'OPERATION' })
  await expect(client.callJson('test.echo', {})).rejects.toMatchObject({ kind: 'input', code: 'OPERATION' })
  expect(await client.callBytes('test.echo', Uint8Array.of(42))).toEqual(Uint8Array.of(42))
}, 120000)
