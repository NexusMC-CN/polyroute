import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { registerPlugins } from '../../src/plugin/index.js'
import type { RuntimePlugin } from '../../src/plugin/index.js'

describe('native Fastify plugins', () => {
  it('registers callback and async plugins in declaration order with Fastify encapsulation', async () => {
    const app = Fastify()
    const order: string[] = []
    const plugins: RuntimePlugin[] = [
      {
        name: 'parent',
        plugin: (scope, _options, done) => {
          order.push('parent')
          scope.decorate('brand', 'PolyRoute')
          scope.get('/parent', async function () { return this.brand })
          done()
        },
      },
      {
        name: 'child',
        plugin: async (scope) => {
          order.push('child')
          scope.get('/child', async () => 'child')
        },
      },
    ]

    registerPlugins(app, plugins)
    await app.ready()
    expect(order).toEqual(['parent', 'child'])
    expect((await app.inject('/parent')).body).toBe('PolyRoute')
    expect((await app.inject('/child')).body).toBe('child')
    expect(app.hasDecorator('brand')).toBe(false)
    await app.close()
  })

  it('passes plugin options through Fastify and rejects startup errors', async () => {
    const app = Fastify()
    registerPlugins(app, [{
      name: 'configured',
      plugin: async (scope, options) => {
        scope.get('/configured', async () => options.label)
      },
      options: { label: 'ready' },
    }])
    await app.ready()
    expect((await app.inject('/configured')).body).toBe('ready')
    await app.close()

    const broken = Fastify()
    registerPlugins(broken, [{ name: 'broken', plugin: async () => { throw new Error('boot failed') } }])
    await expect(broken.ready()).rejects.toThrow('boot failed')
    await broken.close().catch(() => undefined)
  })

  it('preserves fastify-plugin encapsulation metadata, dependencies, and Fastify version checks', async () => {
    const app = Fastify()
    const sharedPlugin = Object.assign(async (scope: FastifyInstance) => {
      scope.decorate('sharedByMetadata', true)
    }, {
      [Symbol.for('skip-override')]: true,
      [Symbol.for('plugin-meta')]: { name: 'shared-feature', fastify: '5.x' },
    })
    registerPlugins(app, [{ name: 'registry-name', plugin: sharedPlugin }])
    await app.ready()
    expect(app.hasDecorator('sharedByMetadata')).toBe(true)
    await app.close()

    const missingDependency = Fastify()
    const dependentPlugin = Object.assign(async () => {}, {
      [Symbol.for('plugin-meta')]: { name: 'dependent', dependencies: ['database'] },
    })
    registerPlugins(missingDependency, [{ name: 'dependent', plugin: dependentPlugin }])
    await expect(missingDependency.ready()).rejects.toThrow(/dependency 'database'.*dependent/i)
    await missingDependency.close().catch(() => undefined)

    const wrongVersion = Fastify()
    const versionedPlugin = Object.assign(async () => {}, {
      [Symbol.for('plugin-meta')]: { name: 'wrong-version', fastify: '0.x' },
    })
    registerPlugins(wrongVersion, [{ name: 'wrong-version', plugin: versionedPlugin }])
    await expect(wrongVersion.ready()).rejects.toThrow(/fastify version/i)
    await wrongVersion.close().catch(() => undefined)
  })

  it('rejects duplicate runtime plugin names before queuing any registration', async () => {
    const app = Fastify()
    let runs = 0
    const plugin = async () => { runs++ }
    expect(() => registerPlugins(app, [
      { name: 'duplicate', plugin },
      { name: 'duplicate', plugin },
    ])).toThrow(/duplicate.*duplicate/i)
    await app.ready()
    expect(runs).toBe(0)
    await app.close()
  })
})
