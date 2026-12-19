import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { createIpcV3FrameDecoder, encodeIpcV3Frame, IPC_LIMITS, IPC_V3_CAPABILITIES, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
const { createConnection }=vi.hoisted(()=>({createConnection:vi.fn()}))
vi.mock('node:net',()=>({createConnection}))
import { BridgeRegistry } from '../../../src/bridge/ipc/registry.js'
import { connectSymmetricBridge } from '../../../src/bridge/ipc/symmetric.js'

it('preserves a received successful stream result if writing its final acknowledgement fails',async()=>{
 class Socket extends EventEmitter {
  destroyed=false
  write(wire:Uint8Array,callback:(error?:Error|null)=>void):boolean{
   const frame=createIpcV3FrameDecoder().push(wire)[0]!
   const deliver=(frames:IpcFrame[])=>this.emit('data',Buffer.concat(frames.map(value=>Buffer.from(encodeIpcV3Frame(value)))))
   if(frame.kind===11&&frame.metadata?.ack===true){queueMicrotask(()=>callback(new Error('ack transport failure')));return true}
   queueMicrotask(()=>{
    callback()
    if(frame.kind===1)deliver([{kind:2,mode:0,requestId:0n,metadata:{clientNonce:frame.metadata!.clientNonce,gatewayArtifactId:'gateway',nodeInstanceId:'b'.repeat(32),sessionId:'c'.repeat(32),capabilities:IPC_V3_CAPABILITIES},payload:new Uint8Array()}])
    else if(frame.kind===12)deliver([{kind:13,mode:0,requestId:0n,payload:new Uint8Array()}])
    else if(frame.kind===10)deliver([
     {kind:8,mode:2,requestId:frame.requestId,payload:Buffer.from('complete response')},
     {kind:10,mode:2,requestId:frame.requestId,payload:new Uint8Array()},
     {kind:11,mode:2,requestId:frame.requestId,payload:new Uint8Array()},
    ])
   });return true
  }
  destroy(){if(!this.destroyed){this.destroyed=true;queueMicrotask(()=>this.emit('close'))}return this}
 }
 const socket=new Socket();createConnection.mockImplementation(()=>{queueMicrotask(()=>socket.emit('connect'));return socket})
 const path=process.platform==='win32'?String.fromCharCode(92,92,46,92,112,105,112,101,92)+'polyroute-terminal-test':'/tmp/polyroute-terminal-test.sock'
 const client=await connectSymmetricBridge({protocolVersion:2,path,token:'token',gatewayArtifactId:'gateway',...IPC_LIMITS},new BridgeRegistry(),'b'.repeat(32))
 try{
  await client.ready();const stream=client.stream('complete.stream');stream.on('error',()=>{});stream.end()
  await vi.waitFor(()=>expect(socket.destroyed).toBe(true))
  const result:Buffer[]=[];for await(const bytes of stream)result.push(bytes)
  expect(Buffer.concat(result).toString()).toBe('complete response')
  await expect(client.callBytes('echo.bytes',new Uint8Array())).rejects.toMatchObject({kind:'unavailable'})
 }finally{await client.close()}
})
