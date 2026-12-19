import { expect, expectTypeOf, it } from 'vitest'
import * as polyroute from '@nexusmc-cn/polyroute'
import type {
  Handler,
  PolyRouteConfig,
  PolyRoutePlugin,
  PolyRouteRequest,
  RouteManifest,
} from '@nexusmc-cn/polyroute'

it('defines application configuration through the public package', () => {
  const config = {
    namespace: 'docs',
    routesDir: './routes',
    host: '127.0.0.1',
    port: 4000,
    tsconfig: './tsconfig.routes.json',
    rescriptConfig: './rescript.json',
    goModuleDir: './backend',
  } as const satisfies PolyRouteConfig
  expect(polyroute.defineConfig(config)).toEqual(config)
  expect(polyroute.defineConfig({})).toEqual({})
})

it('preserves typed configuration and exposes the application contracts', () => {
  const config = polyroute.defineConfig({ port: 4000 } as const)
  expectTypeOf(config.port).toEqualTypeOf<4000>()
  expectTypeOf<Parameters<Handler>[0]>().toEqualTypeOf<PolyRouteRequest>()
  expectTypeOf<PolyRoutePlugin['name']>().toEqualTypeOf<string>()
  expectTypeOf<RouteManifest['manifestVersion']>().toEqualTypeOf<1>()
})
