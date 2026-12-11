import type { FastifyInstance, RouteOptions } from 'fastify'
import type { ApplicationHook, HookLookup, LifecycleHook } from 'fastify/types/hooks.js'
import { resolveDependencies } from './resolve-dependencies.js'

const routeHooks = [
  'onRequest', 'preParsing', 'preValidation', 'preHandler', 'preSerialization',
  'onSend', 'onResponse', 'onTimeout', 'onError', 'onRequestAbort',
] as const satisfies readonly (LifecycleHook & keyof RouteOptions)[]

type RouteHook = typeof routeHooks[number]
type StartupHook = LifecycleHook | Exclude<ApplicationHook, 'onRoute' | 'onRegister'>
type RouteMethod = RouteOptions['method'] extends infer Method
  ? Method extends readonly unknown[]
    ? Method[number] | readonly Method[number][]
    : Method
  : never

export interface ManifestRouteRegistration {
  readonly method: RouteMethod
  readonly url: string
}

/** Attach hooks to a Runtime-owned route during its registration. */
export interface NodePluginRoute {
  readonly url: string
  readonly method: RouteMethod
  addHook<K extends RouteHook>(name: K, hook: HookLookup<K>): void
}

type RouteRegistrationHook = (route: NodePluginRoute) => undefined

export interface NodePluginContext {
  addHook(name: 'onRoute', hook: RouteRegistrationHook): void
  addHook<K extends StartupHook>(name: K, hook: HookLookup<K>): void
  decorate(name: string | symbol, value: unknown, dependencies?: string[]): void
  decorateRequest(name: string | symbol, value: unknown, dependencies?: string[]): void
  decorateReply(name: string | symbol, value: unknown, dependencies?: string[]): void
  getDecorator<T>(name: string | symbol): T
}

export interface PolyRoutePlugin {
  readonly name: string
  readonly dependencies?: readonly string[]
  register(context: NodePluginContext): void | Promise<void>
}

/**
 * Apply the static Node registry before registering the public Manifest routes.
 * Pass the exact method/url pairs that the Runtime will register from its Manifest,
 * including any method aliases. Register internal routes and Runtime authentication
 * hooks before calling this.
 */
export async function registerPlugins(
  app: FastifyInstance,
  plugins: readonly PolyRoutePlugin[],
  manifestRoutes: readonly ManifestRouteRegistration[],
): Promise<void> {
  const ordered = resolveDependencies(plugins)
  if (ordered.length === 0) return

  // Fastify accepts onRoute hooks even after ready(), but the boot queue is closed.
  try {
    app.after(() => {})
  } catch (error) {
    throw new Error('Node plugin registration is closed', { cause: error })
  }

  let registering: string | undefined
  let ready = false
  const manifestRouteKeys = new Set(manifestRoutes.map(routeKey))
  const registrationErrors: Error[] = []
  app.addHook('onReady', async () => {
    ready = true
    if (registrationErrors.length > 0) {
      throw new AggregateError(
        registrationErrors,
        registrationErrors.map((error) => error.message).join('; '),
      )
    }
  })
  app.addHook('onRoute', ({ method, url }) => {
    if (!manifestRouteKeys.has(routeKey({ method, url }))) {
      const phase = ready ? 'after Node startup' : registering ? `by Node plugin "${registering}"` : 'during Node startup'
      registrationErrors.push(new Error(`Cannot register route ${method} ${url} ${phase}; it is not declared in the Runtime manifest`))
      return
    }
    if (ready) {
      registrationErrors.push(new Error(`Cannot register route ${method} ${url} after Node startup`))
      return
    }
    if (registering !== undefined) {
      registrationErrors.push(new Error(`Node plugin "${registering}" cannot register route ${method} ${url}; only the Runtime registers Manifest routes`))
    }
  })

  for (const plugin of ordered) {
    function assertRegistering(): void {
      if (ready || registering !== plugin.name) {
        throw new Error(`Node plugin "${plugin.name}" registration is closed`)
      }
    }

    const context: NodePluginContext = Object.freeze({
      addHook(name: StartupHook | 'onRoute', hook: unknown) {
        assertRegistering()
        if (name === 'onRoute') {
          app.addHook('onRoute', (options) => runRouteHook(plugin.name, options, hook as RouteRegistrationHook))
        } else {
          if ((name as string) === 'onRegister') throw new Error('Node plugins cannot register onRegister hooks')
          app.addHook(name, hook as HookLookup<StartupHook>)
        }
      },
      decorate(name: string | symbol, value: unknown, dependencies?: string[]) {
        assertRegistering()
        app.decorate(name, value, dependencies)
      },
      decorateRequest(name: string | symbol, value: unknown, dependencies?: string[]) {
        assertRegistering()
        app.decorateRequest(name, value, dependencies)
      },
      decorateReply(name: string | symbol, value: unknown, dependencies?: string[]) {
        assertRegistering()
        app.decorateReply(name, value, dependencies)
      },
      getDecorator<T>(name: string | symbol) {
        return app.getDecorator<T>(name)
      },
    })

    registering = plugin.name
    try {
      await plugin.register(context)
    } finally {
      registering = undefined
    }
  }
}

function routeKey(route: ManifestRouteRegistration): string {
  const methods = Array.isArray(route.method) ? [...route.method] : [route.method]
  methods.sort()
  return JSON.stringify([methods, route.url])
}

function runRouteHook(pluginName: string, options: RouteOptions, hook: RouteRegistrationHook): void {
  let active = true
  const route: NodePluginRoute = Object.freeze({
    url: options.url,
    method: Array.isArray(options.method) ? Object.freeze([...options.method]) : options.method,
    addHook<K extends RouteHook>(name: K, handler: HookLookup<K>) {
      if (!active) throw new Error(`Node plugin "${pluginName}" route hook registration is closed`)
      if (!routeHooks.includes(name)) throw new Error(`Invalid route hook: ${name}`)
      const existing = options[name]
      const hooks = Array.isArray(existing) ? existing : existing ? [existing] : []
      Object.assign(options, { [name]: [...hooks, handler] })
    },
  })
  try {
    hook(route)
  } finally {
    active = false
  }
}
