import {
  NODE_READY_PATH,
  ROUTE_ID_HEADER,
  ROUTE_PARAMS_HEADER,
  type NodeReadiness,
} from '@nexusmc/polyroute-shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'

export function hasRouteMetadata(request: FastifyRequest): boolean {
  return request.headers[ROUTE_ID_HEADER] !== undefined || request.headers[ROUTE_PARAMS_HEADER] !== undefined
}

export function registerReadiness(runtime: FastifyInstance, readiness: NodeReadiness) {
  runtime.addHook('onRequest', async (request, reply) => {
    // A request carrying route metadata belongs to the application, even at the probe path.
    if (request.method === 'GET' && !hasRouteMetadata(request) && request.url.split('?', 1)[0] === NODE_READY_PATH) {
      return reply.send(readiness)
    }
  })
}
