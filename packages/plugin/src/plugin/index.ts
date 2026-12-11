import type { FastifyInstance, FastifyPluginAsync, FastifyPluginCallback, FastifyPluginOptions } from 'fastify'

export type PolyRoutePlugin = FastifyPluginCallback<any> | FastifyPluginAsync<any>

export interface RuntimePlugin {
  readonly name: string
  readonly plugin: PolyRoutePlugin
  readonly options?: FastifyPluginOptions
}

/** Queue native Fastify plugins in configured order, retaining Fastify's boot and encapsulation rules. */
export function registerPlugins(app: FastifyInstance, plugins: readonly RuntimePlugin[]): void {
  const names = new Set<string>()
  for (const plugin of plugins) {
    if (names.has(plugin.name)) throw new Error(`Duplicate Node plugin: ${plugin.name}`)
    names.add(plugin.name)
  }
  for (const plugin of plugins) {
    if (plugin.options === undefined) app.register(plugin.plugin)
    else app.register(plugin.plugin, plugin.options)
  }
}
