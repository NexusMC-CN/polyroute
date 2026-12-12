import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readConfig } from '../../src/config/index.js'
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function read(value: unknown) {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-routing-'))
  roots.push(root)
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify(value))
  return readConfig(root)
}
it('defaults filesystem routing and preserves legacy settings', async () => {
  expect(await read({ routesDir: 'api', routeParams: true })).toMatchObject({ routing: { filesystem: { directory: 'api', prefix: '', exclude: [], routeParams: true }, go: [] } })
})
it('disables scanning without a routes directory and keeps Go registration entries', async () => {
  expect(await read({ routing: { filesystem: false, go: [{ package: 'example.com/app/api', function: 'RegisterRoutes' }] } })).toMatchObject({ routing: { filesystem: false, go: [{ package: 'example.com/app/api', function: 'RegisterRoutes' }] } })
})
it.each([null, [], { filesystem: null }, { filesystem: { prefix: 'api' } }, { filesystem: { directory: '../outside' } }, { filesystem: { exclude: ['../outside'] } }, { go: [{ package: '../bad', function: 'Register' }] }, { go: [{ package: 'example.com/api', function: 'register' }] }, { filesystem: { typo: true } }])('rejects invalid routing settings %j', async routing => {
  await expect(read({ routing })).rejects.toThrow(/routing/i)
})
it('rejects competing legacy and new directory settings', async () => {
  await expect(read({ routesDir: 'old', routing: { filesystem: { directory: 'new' } } })).rejects.toThrow(/routing|routesDir/i)
})
