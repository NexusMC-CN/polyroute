import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { createIpcV3FrameDecoder, encodeIpcV3Frame, IPC_LIMITS, IPC_V3_CAPABILITIES, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
import { BridgeRegistry } from '../../../src/bridge/ipc/registry.js'
import { CreditDuplex, SessionBudget } from '../../../src/bridge/ipc/stream.js'
import { connectSymmetricBridge } from '../../../src/bridge/ipc/symmetric.js'
import { openNegotiatedIpcConnection } from '../../../src/bridge/ipc/connection.js'

async function peer(onFrame?: (frame:IpcFrame,send:(frame:IpcFrame)=>void)=>void, capabilities:readonly string[]=IPC_V3_CAPABILITIES){
 const name='polyroute-symmetric-'+randomBytes(8).toString('hex')
 const path=process.platform==='win32'?String.fromCharCode(92,92,46,92,112,105,112,101,92)+name:join(tmpdir(),name+'.sock')
 const sockets=new Set<Socket>(),frames:IpcFrame[]=[]
 const server=createServer(socket=>{
  sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket))
  const decoder=createIpcV3FrameDecoder(),send=(frame:IpcFrame)=>socket.write(encodeIpcV3Frame(frame))
  socket.on('data',chunk=>{try{for(const frame of decoder.push(chunk)){
   if(frame.kind===1){send({kind:2,mode:0,requestId:0n,metadata:{clientNonce:frame.metadata!.clientNonce,gatewayArtifactId:'gateway',nodeInstanceId:frame.metadata!.nodeInstanceId,sessionId:'c'.repeat(32),capabilities},payload:new Uint8Array()});continue}
   frames.push(frame)
   if(frame.kind===12)send({kind:13,mode:0,requestId:0n,payload:new Uint8Array()})
   else if(frame.kind===3)setTimeout(()=>send({...frame,kind:4,metadata:{}}),frame.requestId===1n?20:0)
   onFrame?.(frame,send)
  }}catch{socket.destroy()}})
 });server.listen(path);await once(server,'listening')
 return {connection:{protocolVersion:2 as const,path,token:'token',gatewayArtifactId:'gateway',...IPC_LIMITS},frames,get connectionCount(){return sockets.size},send(frame:IpcFrame){for(const socket of sockets)socket.write(encodeIpcV3Frame(frame))},sendBatch(batch:IpcFrame[]){for(const socket of sockets)socket.write(Buffer.concat(batch.map(frame=>encodeIpcV3Frame(frame))))},async close(){for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()))}}
}
it('flushes consumption CREDIT before acknowledging a terminal delivered in the same read',async()=>{
 const server=await peer(frame=>{if(frame.kind===10)server.sendBatch([
  {kind:8,mode:2,requestId:frame.requestId,payload:Uint8Array.of(7)},
  {kind:10,mode:2,requestId:frame.requestId,payload:new Uint8Array()},
  {kind:11,mode:2,requestId:frame.requestId,payload:new Uint8Array()},
 ])}),client=await connectSymmetricBridge(server.connection,new BridgeRegistry(),'b'.repeat(32))
 try{
  await client.ready();const stream=client.stream('ordered.stream');stream.on('data',()=>{});stream.end()
  await vi.waitFor(()=>expect(server.frames.filter(frame=>frame.kind===9||frame.kind===11)).toHaveLength(2))
  expect(server.frames.filter(frame=>frame.kind===9||frame.kind===11).map(frame=>frame.kind)).toEqual([9,11])
  expect(await client.callBytes('echo.bytes',Uint8Array.of(8))).toEqual(Uint8Array.of(8))
 }finally{await client.close();await server.close()}
})
it('orders HALF_CLOSE after queued DATA for the same logical stream',async()=>{
 const server=await peer(),channel=await openNegotiatedIpcConnection(server.connection,()=>{},()=>{},{nodeInstanceId:'b'.repeat(32)})
 try{
  await Promise.all([
   channel.send({kind:3,mode:1,requestId:1n,metadata:{operation:'echo.bytes',timeoutMs:5000},payload:Buffer.alloc(1048576)}),
   channel.send({kind:8,mode:2,requestId:3n,payload:Buffer.alloc(65536)}),
   channel.send({kind:10,mode:2,requestId:3n,payload:new Uint8Array()}),
  ])
  await vi.waitFor(()=>expect(server.frames.filter(frame=>frame.requestId===3n)).toHaveLength(2))
  expect(server.frames.filter(frame=>frame.requestId===3n).map(frame=>frame.kind)).toEqual([8,10])
 }finally{await channel.close();await server.close()}
})
it('correlates odd outbound and even inbound unary calls independently after freezing registration',async()=>{
 const server=await peer(),registry=new BridgeRegistry()
 registry.registerJson('echo',async input=>({node:input}))
 registry.registerBytes('echo.bytes',async input=>input)
 const client=await connectSymmetricBridge(server.connection,registry,'b'.repeat(32))
 try{
  await client.ready()
  expect(()=>registry.registerJson('late',async x=>x)).toThrow(/frozen/)
  const calls=Promise.all([client.callJson('echo',{go:1}),client.callBytes('echo.bytes',Uint8Array.of(2))])
  server.send({kind:3,mode:0,requestId:2n,metadata:{operation:'echo',timeoutMs:5000},payload:Buffer.from('{"reverse":3}')})
  server.send({kind:3,mode:1,requestId:4n,metadata:{operation:'echo.bytes',timeoutMs:5000},payload:Uint8Array.of(4)})
  expect(await calls).toEqual([{go:1},Uint8Array.of(2)])
  await vi.waitFor(()=>expect(server.frames.filter(frame=>frame.kind===4).map(frame=>frame.requestId).sort()).toEqual([2n,4n]))
  expect(JSON.parse(Buffer.from(server.frames.find(frame=>frame.kind===4&&frame.requestId===2n)!.payload).toString())).toEqual({node:{reverse:3}})
  expect(server.frames.filter(frame=>frame.kind===3).map(frame=>frame.requestId)).toEqual([1n,3n])
 }finally{await client.close();await server.close()}
})
it('refuses ready when a frozen registry requires a missing reverse capability',async()=>{
 const server=await peer(undefined,['unary-json','unary-bytes']),registry=new BridgeRegistry()
 registry.registerJson('echo',async x=>x)
 const client=await connectSymmetricBridge(server.connection,registry,'b'.repeat(32))
 try{await expect(client.ready()).rejects.toThrow(/capabilit/i);expect(server.frames).toHaveLength(0)}finally{await client.close();await server.close()}
})
it('propagates reverse cancellation without executing a callback twice',async()=>{
 const server=await peer(),registry=new BridgeRegistry();let began=false,cancelled=false
 registry.registerJson('wait',async(_,{signal})=>{began=true;await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{cancelled=true;resolve()},{once:true}));return null})
 const client=await connectSymmetricBridge(server.connection,registry,'b'.repeat(32))
 try{
  await client.ready()
  server.send({kind:3,mode:0,requestId:2n,metadata:{operation:'wait',timeoutMs:5000},payload:Buffer.from('null')})
  await vi.waitFor(()=>expect(began).toBe(true))
  server.send({kind:6,mode:0,requestId:2n,payload:new Uint8Array()})
  await vi.waitFor(()=>expect(cancelled).toBe(true))
  await vi.waitFor(()=>expect(server.frames.filter(frame=>frame.kind===5&&frame.requestId===2n)).toHaveLength(1))
  expect(server.frames.find(frame=>frame.kind===5)!.metadata!.kind).toBe('cancelled')
 }finally{await client.close();await server.close()}
})
it('transfers a stream beyond one MiB and keeps logical half close independent from transport',async()=>{
 let remote:CreditDuplex|undefined,replyFinished=false
 const server=await peer((frame,send)=>{
  if(frame.kind===7){
   remote=new CreditDuplex({requestId:frame.requestId,budget:new SessionBudget(),send:async value=>{send(value)}})
   remote.on('error',()=>{})
   void(async()=>{let total=0;for await(const data of remote!)total+=data.length;await new Promise<void>(resolve=>remote!.end(Buffer.from(String(total)),resolve));replyFinished=true;send({kind:11,mode:2,requestId:frame.requestId,payload:new Uint8Array()})})()
  }else if(frame.kind===8)remote!.receiveData(frame.payload)
  else if(frame.kind===9)remote!.receiveCredit(frame.metadata!.bytes as number)
  else if(frame.kind===10)remote!.receiveHalfClose()
  else if(frame.kind===11&&frame.metadata?.ack===true)remote!.complete()
 })
 const client=await connectSymmetricBridge(server.connection,new BridgeRegistry(),'b'.repeat(32))
 try{
  await client.ready()
  const stream=client.stream('echo.stream'),count=2*1024*1024+17
  stream.end(Buffer.alloc(count,8))
  const parts:Buffer[]=[];for await(const data of stream)parts.push(data)
  expect(Buffer.concat(parts).toString()).toBe(String(count))
  await vi.waitFor(()=>expect(server.frames.some(frame=>frame.kind===11&&frame.metadata?.ack===true)).toBe(true))
  expect(replyFinished).toBe(true)
  expect(await client.callJson('echo',{after:true})).toEqual({after:true})
  await vi.waitFor(()=>expect(server.frames.some(frame=>frame.kind===11&&frame.metadata?.ack===true)).toBe(true))
 }finally{await client.close();remote?.shutdown();await server.close()}
},10000)

it('executes a reverse stream handler and waits for its terminal acknowledgement',async()=>{
 let remote:CreditDuplex|undefined,terminal=false
 const server=await peer((frame,send)=>{
  if(frame.requestId!==2n)return
  if(frame.kind===8)remote!.receiveData(frame.payload)
  else if(frame.kind===9)remote!.receiveCredit(frame.metadata!.bytes as number)
  else if(frame.kind===10)remote!.receiveHalfClose()
  else if(frame.kind===11){terminal=true;remote!.complete();send({kind:11,mode:2,requestId:2n,metadata:{ack:true},payload:new Uint8Array()})}
 })
 const registry=new BridgeRegistry()
 registry.registerStream('node.stream',async stream=>{let count=0;for await(const data of stream)count+=data.length;stream.end(Buffer.from(String(count)))})
 const client=await connectSymmetricBridge(server.connection,registry,'b'.repeat(32))
 try{
  await client.ready()
  remote=new CreditDuplex({requestId:2n,budget:new SessionBudget(),send:async frame=>server.send(frame)});remote.on('error',()=>{})
  server.send({kind:7,mode:2,requestId:2n,metadata:{operation:'node.stream',timeoutMs:5000},payload:new Uint8Array()})
  remote.end(Buffer.alloc(1048593))
  const result:Buffer[]=[];for await(const data of remote)result.push(data)
  expect(Buffer.concat(result).toString()).toBe('1048593')
  await vi.waitFor(()=>expect(terminal).toBe(true))
 }finally{await client.close();remote?.shutdown();await server.close()}
},10000)

it('validates in flight stream frames after cancellation and keeps subsequent calls usable',async()=>{
 const server=await peer((frame,send)=>{if(frame.kind===6){
  send({kind:8,mode:2,requestId:frame.requestId,payload:Uint8Array.of(9)})
  send({kind:9,mode:2,requestId:frame.requestId,metadata:{bytes:65536},payload:new Uint8Array()})
  send({kind:10,mode:2,requestId:frame.requestId,payload:new Uint8Array()})
  send({kind:5,mode:2,requestId:frame.requestId,metadata:{kind:'cancelled',code:'CONTEXT',message:'cancelled'},payload:new Uint8Array()})
 }})
 const client=await connectSymmetricBridge(server.connection,new BridgeRegistry(),'b'.repeat(32))
 try{
  await client.ready();const controller=new AbortController(),stream=client.stream('cancel.stream',{signal:controller.signal})
  const failure=once(stream,'error');stream.write(Buffer.alloc(65536))
  await vi.waitFor(()=>expect(server.frames.some(frame=>frame.kind===8)).toBe(true))
  controller.abort();expect((await failure)[0].kind).toBe('cancelled')
  await vi.waitFor(()=>expect(server.frames.some(frame=>frame.kind===11&&frame.metadata?.ack===true)).toBe(true))
  expect(await client.callJson('echo',{afterCancel:true})).toEqual({afterCancel:true})
 }finally{await client.close();await server.close()}
})

it('bounds streams at 32 per session and fails closed on unknown stream IDs',async()=>{
 const server=await peer(),client=await connectSymmetricBridge(server.connection,new BridgeRegistry(),'b'.repeat(32))
 try{
  await client.ready()
  for(let i=0;i<32;i++)client.stream('idle.stream').on('error',()=>{})
  expect(()=>client.stream('over.stream')).toThrow(/quota/i)
  server.send({kind:8,mode:2,requestId:999n,payload:Uint8Array.of(1)})
  await vi.waitFor(()=>expect(server.connectionCount).toBe(0))
  await expect(client.callBytes('echo.bytes',new Uint8Array())).rejects.toMatchObject({kind:'unavailable'})
 }finally{await client.close();await server.close()}
})

it('maps a Node stream handler failure to business without exposing its error text',async()=>{
 const server=await peer(),registry=new BridgeRegistry()
 registry.registerStream('failure.stream',async stream=>{stream.destroy(new Error('private handler detail'))})
 const client=await connectSymmetricBridge(server.connection,registry,'b'.repeat(32))
 try{
  await client.ready();server.send({kind:7,mode:2,requestId:2n,metadata:{operation:'failure.stream',timeoutMs:5000},payload:new Uint8Array()})
  await vi.waitFor(()=>expect(server.frames.some(frame=>frame.kind===5&&frame.requestId===2n)).toBe(true))
  const failure=server.frames.find(frame=>frame.kind===5)!
  expect(failure.metadata!.kind).toBe('business')
  expect(failure.metadata!.message).not.toContain('private handler detail')
  server.send({kind:11,mode:2,requestId:2n,metadata:{ack:true},payload:new Uint8Array()})
 }finally{await client.close();await server.close()}
})

it('sends automatic HALF_CLOSE before the handler terminal frame',async()=>{
 const server=await peer(),registry=new BridgeRegistry()
 registry.registerStream('auto.stream',async stream=>{for await(const _data of stream){}})
 const client=await connectSymmetricBridge(server.connection,registry,'b'.repeat(32))
 try{
  await client.ready()
  server.send({kind:7,mode:2,requestId:2n,metadata:{operation:'auto.stream',timeoutMs:5000},payload:new Uint8Array()})
  server.send({kind:10,mode:2,requestId:2n,payload:new Uint8Array()})
  await vi.waitFor(()=>expect(server.frames.filter(frame=>frame.requestId===2n)).toHaveLength(2))
  expect(server.frames.filter(frame=>frame.requestId===2n).map(frame=>frame.kind)).toEqual([10,11])
  server.send({kind:11,mode:2,requestId:2n,metadata:{ack:true},payload:new Uint8Array()})
 }finally{await client.close();await server.close()}
})
