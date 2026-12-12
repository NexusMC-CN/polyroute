import type { FastifyInstance } from 'fastify'
import { parseIpcBridgeConnection, type IpcBridgeConnection } from '@nexusmc/polyroute-shared'
import { createGoBridgeClient, removedGoBridgeRequest, type GoBridgeClient } from './client.js'
import { IpcBridgeError } from './ipc/error.js'

declare module 'fastify' { interface FastifyInstance { polyrouteGo?: GoBridgeClient } }
interface RuntimeBridgeState {
  artifact: string
  current?: GoBridgeClient
  closed: boolean
  pending: Set<Promise<GoBridgeClient>>
  replacements: Promise<void>
  close(): Promise<void>
}
const connections = new WeakMap<FastifyInstance, RuntimeBridgeState>()
function unavailable(): IpcBridgeError { return new IpcBridgeError('unavailable', 'Runtime Go Bridge is closed') }

/** Install only after authenticating; native plugins can call it during boot. */
export async function installRuntimeBridge(app: FastifyInstance, value: IpcBridgeConnection): Promise<void> {
  if (connections.has(app)) throw new Error('Runtime Go Bridge is already installed')
  const connection = parseIpcBridgeConnection(value)
  const state: RuntimeBridgeState = { artifact: connection.gatewayArtifactId, closed: false, pending: new Set(), replacements: Promise.resolve(), async close() {
    state.closed = true
    await Promise.allSettled([state.current?.close(), ...[...state.pending].map(opening => opening.then(client => client.close())), state.replacements])
  } }
  app.addHook('onClose', () => state.close())
  connections.set(app, state)
  const opening = createGoBridgeClient(connection); state.pending.add(opening)
  try {
    const client = await opening
    if (state.closed) { await client.close(); throw unavailable() }
    state.current = client
    const facade: GoBridgeClient = {
      callJson: (operation, input, options) => state.closed ? Promise.reject(unavailable()) : state.current!.callJson(operation, input, options),
      callBytes: (operation, input, options) => state.closed ? Promise.reject(unavailable()) : state.current!.callBytes(operation, input, options),
      close: () => state.close(),
    }
    Object.defineProperty(facade, 'request', { value: removedGoBridgeRequest })
    app.decorate('polyrouteGo', facade)
  } finally { state.pending.delete(opening) }
}

/** Serialize replacement, authenticate first, and retain the old client on failure. */
export async function updateRuntimeBridge(app: FastifyInstance, value: unknown): Promise<void> {
  const state = connections.get(app)
  if (value === null && !state) return
  if (!state) throw new Error('Runtime has no configured Go Bridge')
  if (state.closed) throw unavailable()
  const connection = parseIpcBridgeConnection(value)
  if (connection.gatewayArtifactId !== state.artifact) throw new Error('Cannot reconnect Node to a different Gateway artifact')
  const replacement = state.replacements.catch(() => {}).then(async () => {
    if (state.closed) throw unavailable()
    const opening = createGoBridgeClient(connection); state.pending.add(opening)
    try {
      const next = await opening
      if (state.closed) { await next.close(); throw unavailable() }
      const previous = state.current!; state.current = next
      await previous.close()
    } finally { state.pending.delete(opening) }
  })
  state.replacements = replacement
  await replacement
}
