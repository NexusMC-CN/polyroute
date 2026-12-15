import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readConfig } from '../../src/config/index.js'

const roots: string[] = []

it('defaults to no trusted upstream proxies and preserves explicit IP networks', async () => {
  const { root, read } = await configWith([])
  expect((await read()).ingress).toEqual({ trustedProxies: [] })
  const trustedProxies = ['127.0.0.1', '127.0.0.0/8', '::1', '2001:db8::/32']
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ ingress: { trustedProxies } }))
  expect((await read()).ingress).toEqual({ trustedProxies })
})

it.each([null, [], { trustedProxies: null }, { trustedProxies: '*' }, { trustedProxies: [42] }, { trustedProxies: ['*'] },
  { trustedProxies: ['localhost'] }, { trustedProxies: [''] }, { trustedProxies: ['127.0.0.1/8'] },
  { trustedProxies: ['127.0.0.0/33'] }, { trustedProxies: ['2001:db8::1/32'] },
  { trustedProxies: ['fe80::1%eth0'] }, { trustedProxies: ['::/129'] }, { extra: [] },
])('rejects invalid trusted upstream configuration %j', async ingress => {
  const { root, read } = await configWith([])
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ ingress }))
  await expect(read()).rejects.toThrow(/ingress|trustedProxies/i)
})

it.each([null, [], { exclude: 'data' }, { exclude: ['../outside'] }, { exclude: ['/absolute'] }, { exclude: [42] }, { unexpected: true }])('rejects invalid Node snapshot configuration %j', async nodeSnapshot => {
  const { root, read } = await configWith([])
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ nodeSnapshot }))
  await expect(read()).rejects.toThrow(/nodeSnapshot/)
})

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function configWith(plugins: unknown) {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-plugin-config-'))
  roots.push(root)
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ plugins }))
  return { root, read: () => readConfig(root) }
}

it('retains native plugin declarations and resource include options', async () => {
  const { read } = await configWith([{
    name: 'static',
    module: 'application-assets',
    options: { root: 'public', prefix: '/assets/' },
    routes: [{ id: 'assets', path: '/assets/*', methods: ['GET'] }],
    includes: { root: 'public' },
  }])

  await expect(read()).resolves.toMatchObject({
    plugins: [{
      name: 'static',
      module: 'application-assets',
      options: { root: 'public', prefix: '/assets/' },
      routes: [{ id: 'assets', path: '/assets/*', methods: ['GET'] }],
      includes: { root: 'public' },
    }],
  })
})

it('rejects a plugin include directory that escapes the application root', async () => {
  const { read } = await configWith([{
    name: 'static',
    module: 'application-assets',
    includes: { root: '../outside' },
  }])

  await expect(read()).rejects.toThrow(/includes.*traversal/i)
})

it('rejects public plugin routes without stable declarations', async () => {
  const { read } = await configWith([{
    name: 'autoload',
    module: 'application-routes',
    routes: [{ path: '/users/:id', methods: ['GET'] }],
  }])

  await expect(read()).rejects.toThrow(/route.*id|stable/i)
})

it('defaults Gateway request limits and accepts bounded overrides', async () => {
  const { root, read } = await configWith([])
  await expect(read()).resolves.toMatchObject({ gateway: { maxRequestBodyBytes: 1048576, requestTimeoutMs: 30000 } })
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ gateway: { maxRequestBodyBytes: 32, requestTimeoutMs: 200 } }))
  await expect(read()).resolves.toMatchObject({ gateway: { maxRequestBodyBytes: 32, requestTimeoutMs: 200 } })
})

it.each([null, [], { maxRequestBodyBytes: 0 }, { maxRequestBodyBytes: -1 }, { maxRequestBodyBytes: 1.5 },
  { maxRequestBodyBytes: 2147483648 }, { maxRequestBodyBytes: '32' }, { maxRequestBodyBytes: null },
  { requestTimeoutMs: 0 }, { requestTimeoutMs: 3600001 }, { requestTimeoutMs: Number.MAX_SAFE_INTEGER },
])('rejects invalid Gateway request limits %j before building', async gateway => {
  const { root, read } = await configWith([])
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ gateway }))
  await expect(read()).rejects.toThrow(/gateway/i)
})

it('preserves the ordered standard Go middleware configuration', async () => {
  const { root, read } = await configWith([])
  const middleware = [
    { package: 'example.com/shop/internal/policy', function: 'Authenticate' },
    { package: 'example.com/shop/internal/policy', function: 'Audit' },
  ]
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ gateway: { middleware } }))
  await expect(read()).resolves.toMatchObject({ gateway: { middleware } })
})

it('retains private Go bridge handlers separately from public routes', async () => {
  const { root, read } = await configWith([])
  const operations = [{ operation: 'pricing.quote', mode: 'json', package: 'example.com/shop/internal/pricing', function: 'Quote' }]
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ gateway: { bridge: { operations } } }))
  await expect(read()).resolves.toMatchObject({ gateway: { bridge: {
    operations,
  } } })
})

it.each([null, [], { routes: null }, { routes: [{ method: 'POST', path: '//quote', package: 'example.com/app', function: 'Quote' }] },
  { routes: [{ method: 'POST', path: '/__polyroute/ready', package: 'example.com/app', function: 'Quote' }] },
  { routes: [{ method: 'POST', path: '/a/../quote', package: 'example.com/app', function: 'Quote' }] },
  { routes: [{ method: 'POST', path: '/:id', package: 'example.com/app', function: 'Quote' }] },
  { routes: [{ method: 'POST', path: '/quote', package: '../app', function: 'Quote' }] },
  { routes: [{ method: 'POST', path: '/quote', package: 'example.com/app', function: 'quote' }] },
  { routes: [], requestTimeoutMs: 0 }, { routes: [], extra: true },
])('rejects invalid private bridge configuration %j', async bridge => {
  const { root, read } = await configWith([])
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ gateway: { bridge } }))
  await expect(read()).rejects.toThrow(/bridge/i)
})

it.each([null, {}, 'policy', [null], [{ package: '../policy', function: 'Auth' }],
  [{ package: 'example.com/app/policy', function: 'auth' }],
  [{ package: 'example.com/app/policy', function: 'Auth()' }],
  [{ package: 'example.com/app/policy;bad', function: 'Auth' }],
])('rejects invalid Go middleware configuration %j before building', async middleware => {
  const { root, read } = await configWith([])
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ gateway: { middleware } }))
  await expect(read()).rejects.toThrow(/middleware/i)
})
