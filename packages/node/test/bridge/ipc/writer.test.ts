import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { createIpcV3FrameDecoder, encodeIpcV3Frame, IPC_LIMITS, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
const { createConnection }=vi.hoisted(()=>({createConnection:vi.fn()}))
vi.mock('node:net',()=>({createConnection}))
import { openIpcConnection } from '../../../src/bridge/ipc/connection.js'
import { connectSymmetricBridge } from '../../../src/bridge/ipc/symmetric.js'
import { BridgeRegistry } from '../../../src/bridge/ipc/registry.js'

it('keeps a terminal stream in the quota until its acknowledgement is written',async()=>{
 class Socket extends EventEmitter {
  destroyed=false;ackBlocked=false
  write(wire:Uint8Array,callback:(error?:Error|null)=>void):boolean{
   const frame=createIpcV3FrameDecoder().push(wire)[0]!
   const receive=(frames:IpcFrame[])=>this.emit('data',Buffer.concat(frames.map(value=>encodeIpcV3Frame(value))))
   if(frame.kind===1)queueMicrotask(()=>{callback();receive([{kind:2,mode:0,requestId:0n,metadata:{clientNonce:frame.metadata!.clientNonce,gatewayArtifactId:'gateway',nodeInstanceId:'b'.repeat(32),sessionId:'c'.repeat(32),capabilities:['unary-json','unary-bytes','stream-bytes']},payload:new Uint8Array()}])})
   else if(frame.kind===12)queueMicrotask(()=>{callback();receive([{kind:13,mode:0,requestId:0n,payload:new Uint8Array()}])})
   else if(frame.kind===10)queueMicrotask(()=>{callback();receive([{kind:10,mode:2,requestId:frame.requestId,payload:new Uint8Array()},{kind:11,mode:2,requestId:frame.requestId,payload:new Uint8Array()}])})
   else if(frame.kind===11){this.ackBlocked=true;return false}
   else queueMicrotask(()=>callback())
   return true
  }
  destroy(){if(!this.destroyed){this.destroyed=true;queueMicrotask(()=>this.emit('close'))}return this}
 }
 const socket=new Socket();createConnection.mockImplementation(()=>{queueMicrotask(()=>socket.emit('connect'));return socket})
 const path=process.platform==='win32'?String.fromCharCode(92,92,46,92,112,105,112,101,92)+'polyroute-ack-quota':'/tmp/polyroute-ack-quota.sock'
 const client=await connectSymmetricBridge({protocolVersion:2,path,token:'token',gatewayArtifactId:'gateway',...IPC_LIMITS},new BridgeRegistry(),'b'.repeat(32))
 try{
  await client.ready()
  const first=client.stream('echo.stream');first.resume();first.on('error',()=>{});first.end()
  for(let i=1;i<32;i++)client.stream('idle.stream').on('error',()=>{})
  await vi.waitFor(()=>{expect(first.closed).toBe(true);expect(socket.ackBlocked).toBe(true)})
  expect(()=>client.stream('extra.stream').on('error',()=>{})).toThrow(/quota/i)
 }finally{await client.close()}
})

it('keeps a separate control reserve and sends CANCEL ahead of buffered DATA',async()=>{
 class Socket extends EventEmitter {
  destroyed=false
  readonly frames:IpcFrame[]=[]
  readonly blocked:Array<(error?:Error|null)=>void>=[]
  write(wire:Uint8Array,callback:(error?:Error|null)=>void):boolean {
   const frame=createIpcV3FrameDecoder().push(wire)[0]!;this.frames.push(frame)
   if(frame.kind===1){queueMicrotask(()=>{callback();this.emit('data',Buffer.from(encodeIpcV3Frame({kind:2,mode:0,requestId:0n,metadata:{clientNonce:frame.metadata!.clientNonce,gatewayArtifactId:'gateway',nodeInstanceId:'b'.repeat(32),sessionId:'c'.repeat(32),capabilities:['unary-json','unary-bytes','stream-bytes']},payload:new Uint8Array()}))) });return true}
   if(frame.kind===8){this.blocked.push(callback);return false}
   queueMicrotask(()=>callback());return true
  }
  destroy(){if(!this.destroyed){this.destroyed=true;queueMicrotask(()=>this.emit('close'))}return this}
 }
 const socket=new Socket();createConnection.mockImplementation(()=>{queueMicrotask(()=>socket.emit('connect'));return socket})
 const path=process.platform==='win32'?String.fromCharCode(92,92,46,92,112,105,112,101,92)+'polyroute-writer-test':'/tmp/polyroute-writer-test.sock'
 const channel=await openIpcConnection({protocolVersion:2,path,token:'token',gatewayArtifactId:'gateway',...IPC_LIMITS},()=>{},()=>{},undefined,{nodeInstanceId:'b'.repeat(32)})
 const writes:Promise<void>[]=[]
 try{
  for(let index=0;index<127;index++)writes.push(channel.send({kind:8,mode:2,requestId:1n,payload:new Uint8Array(65536)}).catch(()=>{}))
  writes.push(channel.send({kind:8,mode:2,requestId:1n,payload:new Uint8Array(62464)}).catch(()=>{}))
  writes.push(channel.send({kind:6,mode:0,requestId:1n,payload:new Uint8Array()}).catch(()=>{}))
  for(let index=0;index<4096;index++)writes.push(channel.send({kind:9,mode:2,requestId:3n,metadata:{bytes:1},payload:new Uint8Array()}).catch(()=>{}))
  expect(socket.destroyed).toBe(false)
  socket.blocked.shift()!();socket.emit('drain')
  expect(socket.frames.slice(0,3).map(frame=>frame.kind)).toEqual([1,8,6])
  await Promise.resolve()
  expect(socket.frames[3]!.kind).toBe(9)
  expect(socket.frames[3]!.metadata).toEqual({bytes:4096})
 }finally{await channel.close();await Promise.all(writes)}
})
