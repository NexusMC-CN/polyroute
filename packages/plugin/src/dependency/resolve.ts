import type { PolyRoutePlugin } from '../plugin/index.js'

export function resolveDependencies(plugins: readonly PolyRoutePlugin[]): PolyRoutePlugin[] {
  const byName = new Map<string, PolyRoutePlugin>()
  for (const plugin of plugins) {
    if (byName.has(plugin.name)) throw new Error(`Duplicate Node plugin: ${plugin.name}`)
    byName.set(plugin.name, plugin)
  }

  const ordered: PolyRoutePlugin[] = []
  const resolved = new Set<string>()
  const visiting = new Set<string>()

  function visit(plugin: PolyRoutePlugin): void {
    const { name, dependencies } = plugin
    if (resolved.has(name)) return
    if (visiting.has(name)) {
      const chain = [...visiting]
      throw new Error(`Node plugin dependency cycle: ${[...chain.slice(chain.indexOf(name)), name].join(' -> ')}`)
    }

    visiting.add(name)
    for (const dependency of dependencies ?? []) {
      const required = byName.get(dependency)
      if (!required) throw new Error(`Node plugin "${name}" dependency "${dependency}" is missing`)
      visit(required)
    }
    visiting.delete(name)
    resolved.add(name)
    ordered.push(plugin)
  }

  for (const plugin of plugins) visit(plugin)
  return ordered
}
