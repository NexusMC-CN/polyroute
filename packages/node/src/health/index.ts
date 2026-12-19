import { NODE_PROBE_HEADER, NODE_READY_PATH, type NodeReadiness } from '@nexusmc-cn/polyroute-shared'
import type { FastifyInstance } from 'fastify'

export function registerReadiness(runtime: FastifyInstance, readiness: NodeReadiness) {
  runtime.addHook('onRequest', async (request, reply) => {
    if (request.method === 'GET'
      && request.headers[NODE_PROBE_HEADER] === '1'
      && request.url.split('?', 1)[0] === NODE_READY_PATH) {
      return reply.send(readiness)
    }
  })
}
