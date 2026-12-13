import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { loadPluginModules, validatePluginDescriptors } from '../../src/index.js'

let root = ''
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
})

describe('plugin descriptors', () => {
  it('accepts explicit native patterns and portable conditions without converting them', () => {
    expect(validatePluginDescriptors([{ name: 'native', module: './plugin.mjs', routes: [{
      id: 'version-one', path: '/files/:name.:ext', methods: ['TRACE'], constraints: { version: '1.0.0', host: 'api.example' },
    }] }])[0]!.routes![0]).toEqual({ id: 'version-one', path: '/files/:name.:ext', methods: ['TRACE'], constraints: { host: 'api.example', version: '1.0.0' } })
  })
  it('loads CJS default, ESM default, and named exports from the project package scope', async () => {
    root = await mkdtemp(join(tmpdir(), 'polyroute plugins '))
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
    await mkdir(join(root, 'node_modules', 'scope-plugin'), { recursive: true })
    await writeFile(join(root, 'node_modules', 'scope-plugin', 'package.json'), JSON.stringify({
      name: 'scope-plugin', type: 'module', exports: './index.mjs',
    }))
    await writeFile(join(root, 'node_modules', 'scope-plugin', 'index.mjs'), 'export default async function scopedPlugin () {}\n')
    await writeFile(join(root, 'cjs.cjs'), 'module.exports = function cjsPlugin () {}\n')
    await writeFile(join(root, 'cjs-named.cjs'), 'exports.default = function wrappedCjsPlugin () {}; exports.namedCjs = function namedCjsPlugin () {}\n')
    await writeFile(join(root, 'esm.mjs'), 'export default async function esmPlugin () {}\nexport function namedPlugin () {}\n')

    const loaded = await loadPluginModules([
      { name: 'cjs', module: './cjs.cjs' },
      { name: 'cjs-wrapped', module: './cjs-named.cjs' },
      { name: 'cjs-named', module: './cjs-named.cjs', export: 'namedCjs' },
      { name: 'package-scope', module: 'scope-plugin' },
      { name: 'esm', module: './esm.mjs' },
      { name: 'named', module: './esm.mjs', export: 'namedPlugin', options: { enabled: true } },
    ], root)

    expect(loaded.map(({ name, options }) => [name, options])).toEqual([
      ['cjs', undefined], ['cjs-wrapped', undefined], ['cjs-named', undefined],
      ['package-scope', undefined], ['esm', undefined], ['named', { enabled: true }],
    ])
    expect(loaded.every(({ plugin }) => typeof plugin === 'function')).toBe(true)
  })

  it('resolves an explicitly staged file URL and rejects absent or non-plugin exports', async () => {
    root = await mkdtemp(join(tmpdir(), 'polyroute plugins '))
    const file = join(root, 'staged.mjs')
    await writeFile(file, 'export const value = 1\n')
    await expect(loadPluginModules([{ name: 'missing', module: pathToFileURL(file).href }], root))
      .rejects.toThrow(/missing.*default.*plugin/i)
    await expect(loadPluginModules([{ name: 'absent', module: pathToFileURL(file).href, export: 'nope' }], root))
      .rejects.toThrow(/absent.*nope/i)
  })

  it('loads ESM-only package exports that do not expose a CommonJS require condition', async () => {
    root = await mkdtemp(join(tmpdir(), 'polyroute esm-only '))
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
    const packageRoot = join(root, 'node_modules', 'esm-only-plugin')
    await mkdir(packageRoot, { recursive: true })
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({
      name: 'esm-only-plugin',
      type: 'module',
      exports: { '.': { import: './index.mjs' } },
    }))
    await writeFile(join(packageRoot, 'index.mjs'), 'export default async function esmOnlyPlugin () {}' + String.fromCharCode(10))

    const [loaded] = await loadPluginModules([{ name: 'esm-only', module: 'esm-only-plugin' }], root)

    expect(typeof loaded?.plugin).toBe('function')
  })
  it('validates plugin routes and included paths before loading modules', () => {
    expect(validatePluginDescriptors([{
      name: 'static', module: 'application-assets', options: { root: 'public', prefix: '/assets/' },
      routes: [{ id: 'assets', path: '/assets/*', methods: ['GET'] }],
      includes: { root: 'public' },
    }])).toEqual([{
      name: 'static', module: 'application-assets', options: { root: 'public', prefix: '/assets/' },
      routes: [{ id: 'assets', path: '/assets/*', methods: ['GET'] }],
      includes: { root: 'public' },
    }])
    expect(() => validatePluginDescriptors([{ name: 'bad', module: 'x', includes: { root: '../outside' } }]))
      .toThrow(/relative|traversal/i)
    expect(() => validatePluginDescriptors([{ name: 'bad', module: 'x', options: { fn() {} } }]))
      .toThrow(/JSON/i)
    expect(() => validatePluginDescriptors([{ name: 'bad', module: 'x', options: {}, includes: { root: 'public' } }]))
      .toThrow(/include.*root.*options/i)
  })

  it('selects native ESM import conditions instead of a different CommonJS plugin entry', async () => {
    root = await mkdtemp(join(tmpdir(), 'polyroute conditional '))
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    const packageRoot = join(root, 'node_modules', 'conditional-plugin')
    await mkdir(packageRoot, { recursive: true })
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({
      name: 'conditional-plugin', type: 'module', exports: { '.': { import: './import.mjs', require: './require.cjs' } },
    }))
    await writeFile(join(packageRoot, 'import.mjs'), 'export default function importPlugin() {}')
    await writeFile(join(packageRoot, 'require.cjs'), 'module.exports = function requirePlugin() {}')
    const [loaded] = await loadPluginModules([{ name: 'conditional', module: 'conditional-plugin' }], root)
    expect(loaded!.plugin.name).toBe('importPlugin')
  })

  it('rewrites declared include options into the immutable generation and keeps source descriptors unchanged', async () => {
    root = await mkdtemp(join(tmpdir(), 'polyroute plugins '))
    const generation = join(root, 'generation')
    await mkdir(join(generation, 'public'), { recursive: true })
    await mkdir(join(generation, 'node', 'plugin-modules', '0'), { recursive: true })
    const modulePath = join(generation, 'node', 'plugin-modules', '0', 'plugin.mjs')
    await writeFile(modulePath, 'export default async function plugin () {}\n')
    const descriptor = {
      name: 'static', module: 'polyroute-generation:node/plugin-modules/0/plugin.mjs',
      options: { root: 'public', serve: true }, includes: { root: 'public' },
    }

    const [loaded] = await loadPluginModules([descriptor], root, generation)
    expect(loaded?.options).toEqual({ root: join(generation, 'public'), serve: true })
    expect(descriptor.options.root).toBe('public')
    await expect(loadPluginModules([{
      ...descriptor, module: 'polyroute-generation:../outside.mjs',
    }], root, generation)).rejects.toThrow(/relative|traversal/i)
  })
})
