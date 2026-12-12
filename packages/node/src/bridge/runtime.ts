import type { FastifyInstance } from 'fastify'
import { parseGoBridgeConnection, type GoBridgeConnection } from '@nexusmc/polyroute-shared'
import { createGoBridgeClient, type GoBridgeClient } from './client.js'

declare module 'fastify' { interface FastifyInstance { polyrouteGo?: GoBridgeClient } }
const connections = new WeakMap<FastifyInstance, { artifact: string; replace(connection: GoBridgeConnection): void }>()

export function installRuntimeBridge(app: FastifyInstance, connection: GoBridgeConnection): void {
  const parsed = parseGoBridgeConnection(connection)
  let current = createGoBridgeClient(parsed)
  const facade: GoBridgeClient = { request: input => current.request(input), close: () => current.close() }
  app.decorate('polyrouteGo', facade)
  app.addHook('onClose', () => facade.close())
  connections.set(app, { artifact: parsed.gatewayArtifactId, replace(next) {
    const previous = current
    current = createGoBridgeClient(next)
    void previous.close()
  } })
}

/** Reconnect an existing runtime only to the same compiled Gateway contract. */
export function updateRuntimeBridge(app: FastifyInstance, value: unknown): void {
  const state = connections.get(app)
  if (value === null && !state) return
  const connection = parseGoBridgeConnection(value)
  if (!state || connection.gatewayArtifactId !== state.artifact) throw new Error('Cannot reconnect Node to a different Gateway artifact')
  state.replace(connection)
}
