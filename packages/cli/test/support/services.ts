import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'

/** Local wire peers: exercise real npm clients without external accounts or mail. */
export async function dependencyServices() {
  const sockets = new Set<Socket>()
  const messages: string[] = []
  const commands: string[] = []
  const values = new Map<string, string>()
  function track(socket: Socket) {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
  }
  const redis = createServer(socket => {
    track(socket)
    let buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const command = readCommand(buffer)
        if (!command) break
        buffer = buffer.subarray(command.bytes)
        const [name, key = '', value = ''] = command.args
        commands.push(name!.toUpperCase())
        switch (name!.toUpperCase()) {
          case 'CLIENT': socket.write('+OK\r\n'); break
          case 'PING': socket.write('+PONG\r\n'); break
          case 'SET': values.set(key, value); socket.write('+OK\r\n'); break
          case 'GET': { const data = values.get(key); socket.write(data === undefined ? '$-1\r\n' : '$' + Buffer.byteLength(data) + '\r\n' + data + '\r\n'); break }
          case 'QUIT': socket.end('+OK\r\n'); break
          default: socket.write('-ERR unsupported test command\r\n')
        }
      }
    })
  })
  const smtp = createServer(socket => {
    track(socket)
    socket.write('220 localhost ESMTP\r\n')
    let buffer = ''
    let data: string | undefined
    socket.on('data', chunk => {
      buffer += chunk.toString()
      let end: number
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2)
        if (data !== undefined) {
          if (line === '.') { messages.push(data); data = undefined; socket.write('250 queued locally\r\n') }
          else data += line + '\r\n'
        } else if (/^(?:EHLO|HELO) /i.test(line)) socket.write('250-localhost\r\n250 PIPELINING\r\n')
        else if (/^(?:MAIL FROM|RCPT TO|RSET)/i.test(line)) socket.write('250 OK\r\n')
        else if (line === 'DATA') { data = ''; socket.write('354 end with dot\r\n') }
        else if (line === 'QUIT') socket.end('221 bye\r\n')
        else socket.write('500 unsupported test command\r\n')
      }
    })
  })
  redis.listen(0, '127.0.0.1'); smtp.listen(0, '127.0.0.1')
  await Promise.all([once(redis, 'listening'), once(smtp, 'listening')])
  const port = (server: typeof redis) => (server.address() as { port: number }).port
  return {
    redisUrl: 'redis://127.0.0.1:' + port(redis), smtpPort: port(smtp), messages, commands, sockets,
    async close() {
      for (const socket of sockets) socket.destroy()
      await Promise.all([redis, smtp].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
    },
  }
}

function readCommand(buffer: Buffer): { args: string[]; bytes: number } | undefined {
  const firstLine = buffer.indexOf('\r\n')
  if (firstLine === -1) return
  if (buffer[0] !== 42) throw new Error('Expected a RESP array')
  const count = Number(buffer.toString('utf8', 1, firstLine))
  const args: string[] = []
  let offset = firstLine + 2
  for (let index = 0; index < count; index++) {
    const end = buffer.indexOf('\r\n', offset)
    if (end === -1) return
    if (buffer[offset] !== 36) throw new Error('Expected a RESP bulk string')
    const size = Number(buffer.toString('utf8', offset + 1, end))
    if (buffer.length < end + 2 + size + 2) return
    args.push(buffer.toString('utf8', end + 2, end + 2 + size))
    offset = end + 2 + size + 2
  }
  return { args, bytes: offset }
}
