import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Handler, PolyRouteRequest } from '@nexusmc-cn/polyroute-typescript'
import { expectTypeOf, it } from 'vitest'

it('preserves Fastify request and reply types and supports typed route parameters', () => {
  type UserRoute = { Params: { id: string }; Body: { email: string } }
  expectTypeOf<PolyRouteRequest<UserRoute>>().toExtend<FastifyRequest<UserRoute>>()
  expectTypeOf<Parameters<Handler<UserRoute>>[0]['params']>().toEqualTypeOf<{ id: string }>()
  expectTypeOf<Parameters<Handler<UserRoute>>[1]>().toEqualTypeOf<FastifyReply>()
})
