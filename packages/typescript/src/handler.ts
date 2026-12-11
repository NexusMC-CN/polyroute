import type { FastifyReply, FastifyRequest, RouteGenericInterface } from 'fastify'

export interface PolyRouteRequest<Route extends RouteGenericInterface = RouteGenericInterface>
  extends FastifyRequest<Route> {}

export type Handler<Route extends RouteGenericInterface = RouteGenericInterface> = (
  request: PolyRouteRequest<Route>,
  reply: FastifyReply,
) => unknown
