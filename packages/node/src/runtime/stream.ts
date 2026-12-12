import type { Socket } from 'node:net'
import type { FastifyInstance } from 'fastify'

/** Own sockets only for the standalone private Runtime, including HTTP upgrades. */
export function installStreamShutdown(runtime: FastifyInstance): void {
  const sockets = new Set<Socket>()
  const connected = (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  runtime.server.on('connection', connected)
  let deadline: ReturnType<typeof setTimeout> | undefined
  runtime.addHook('preClose', async () => {
    // Plugins can close their own connections cleanly first. Bound their drain
    // as well as HTTP responses; Server.closeAllConnections omits upgrades.
    deadline = setTimeout(() => {
      for (const socket of sockets) socket.destroy()
    }, 1_000)
    deadline.unref()
  })
  runtime.addHook('onClose', async () => {
    clearTimeout(deadline)
    runtime.server.off('connection', connected)
    for (const socket of sockets) socket.destroy()
    sockets.clear()
  })
}
