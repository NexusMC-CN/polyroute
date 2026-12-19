import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIpcFrameDecoder, encodeIpcFrame, IPC_LIMITS, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
export async function localServer(onFrame?: (frame: IpcFrame, socket: Socket) => void, ack?: (frame: IpcFrame) => IpcFrame) {
  const name = 'polyroute-test-' + randomBytes(8).toString('hex')
  const path = process.platform === 'win32' ? String.fromCharCode(92, 92, 46, 92, 112, 105, 112, 101, 92) + name : join(tmpdir(), name + '.sock')
  const requests: IpcFrame[] = [], cancels: bigint[] = [], sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket))
    const decoder = createIpcFrameDecoder()
    socket.on('data', chunk => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind === 1) {
          const response: IpcFrame = { kind: 2, mode: 0, requestId: 0n, metadata: { gatewayArtifactId: 'gateway', clientNonce: frame.metadata!.clientNonce, sessionId: 'a'.repeat(32) }, payload: new Uint8Array() }
          socket.write(encodeIpcFrame(ack ? ack(response) : response))
        } else {
          if (frame.kind === 3) requests.push(frame)
          if (frame.kind === 6) cancels.push(frame.requestId)
          onFrame?.(frame, socket)
        }
      }
    })
  })
  server.listen(path); await once(server, 'listening')
  return {
    connection: { protocolVersion: 2 as const, path, token: 'secret', gatewayArtifactId: 'gateway', ...IPC_LIMITS }, requests, cancels, sockets,
    respond(frame: IpcFrame) { for (const socket of sockets) socket.write(encodeIpcFrame(frame)) },
    async close() { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())) },
  }
}
export const response = (request: IpcFrame): IpcFrame => ({ ...request, kind: 4, metadata: {} })
