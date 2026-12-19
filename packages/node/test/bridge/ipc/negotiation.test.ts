import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { createIpcFrameDecoder, encodeIpcFrame, IPC_LIMITS } from '@nexusmc-cn/polyroute-shared'
import { openNegotiatedIpcConnection } from '../../../src/bridge/ipc/connection.js'

async function peer(version: 2|3) {
  const name = 'polyroute-negotiate-' + randomBytes(8).toString('hex')
  const path = process.platform === 'win32' ? String.fromCharCode(92,92,46,92,112,105,112,101,92) + name : join(tmpdir(),name+'.sock')
  const sockets=new Set<Socket>(), versions:number[]=[]
  const server=createServer(socket=>{
    sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket))
    const decoder=createIpcFrameDecoder(version);let began=false
    socket.on('data',chunk=>{
      if(!began){versions.push(chunk[2]!);began=true}
      try { for(const frame of decoder.push(chunk)){
        if(frame.kind!==1)throw Error('business call during negotiation')
        const metadata={gatewayArtifactId:'gateway',clientNonce:frame.metadata!.clientNonce,sessionId:'c'.repeat(32),...(version===3?{nodeInstanceId:frame.metadata!.nodeInstanceId,capabilities:['unary-json','unary-bytes']}: {})}
        socket.write(encodeIpcFrame({kind:2,mode:0,requestId:0n,metadata,payload:new Uint8Array()},version))
      }}catch{socket.destroy()}
    })
  });server.listen(path);await once(server,'listening')
  return {connection:{protocolVersion:2 as const,path,token:'secret',gatewayArtifactId:'gateway',...IPC_LIMITS},versions,async close(){for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()))}}
}
it.each([2,3] as const)('negotiates unary against a v%i peer before sending any operation',async version=>{
 const server=await peer(version)
 try{
  const channel=await openNegotiatedIpcConnection(server.connection,()=>{},()=>{},{nodeInstanceId:'b'.repeat(32)})
  expect(channel.version).toBe(version)
  expect(server.versions).toEqual(version===2?[3,2]:[3])
  await channel.close()
 }finally{await server.close()}
})
it.each([2,3] as const)('refuses missing stream capability against a v%i peer without unary downgrade',async version=>{
 const server=await peer(version)
 try{
  await expect(openNegotiatedIpcConnection(server.connection,()=>{},()=>{},{nodeInstanceId:'b'.repeat(32),requiredCapabilities:['stream-bytes']})).rejects.toThrow()
  expect(server.versions).toEqual([3])
 }finally{await server.close()}
})
