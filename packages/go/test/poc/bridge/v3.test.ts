import { expect, it, vi } from 'vitest'
import { prepareProduction } from './production/support.js'
import { openNegotiatedIpcConnection } from '../../../../node/src/bridge/ipc/connection.js'
import type { IpcFrame } from '../../../../shared/src/bridge/ipc/frame.js'
import { connectSymmetricBridge } from '../../../../node/src/bridge/ipc/symmetric.js'
import { BridgeRegistry } from '../../../../node/src/bridge/ipc/registry.js'
import { finished } from 'node:stream/promises'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { installRuntimeBridge } from '../../../../node/src/bridge/runtime.js'
const Fastify=createRequire(new URL('../../../../node/package.json',import.meta.url))('fastify')

it('validates v2 compatibility and shared v3 vectors against the production Go templates', async () => {
  const production = await prepareProduction()
  await production.close()
}, 120000)

it('reauthenticates idle managed callbacks after IPC loss without replaying the old stream',async()=>{
 const production=await prepareProduction(),app=Fastify()
 try{
  const host=await production.start()
  try{
   await installRuntimeBridge(app,host.connection,'b'.repeat(32))
   app.polyrouteGo!.registerJson('node.echo',async input=>({restored:input}))
   await app.ready();const before=await host.control('peer')
   const stream=app.polyrouteGo!.stream('echo.stream'),failed=once(stream,'error')
   await host.control('disconnect')
   expect((await failed)[0].kind).toBe('unavailable')
   await vi.waitFor(async()=>{const id=await host.control('peer');expect(id).toMatch(/^[a-f0-9]{32}$/);expect(id).not.toBe(before)},{timeout:5000})
   await vi.waitFor(async()=>expect((await host.control('stats')).executions).toBe(0))
   expect(await app.polyrouteGo!.callJson('callback.json',{new:true})).toEqual({restored:{new:true}})
  }finally{await app.close();await host.stop()}
 }finally{await production.close()}
},120000)

it('negotiates v3 with the real Gateway and still performs unary calls',async()=>{
 const production=await prepareProduction()
 try{
  const host=await production.start(),frames:IpcFrame[]=[]
  const channel=await openNegotiatedIpcConnection(host.connection,frame=>frames.push(frame),()=>{},{nodeInstanceId:'b'.repeat(32)})
  try{
   expect(channel.version).toBe(3)
   await channel.send({kind:12,mode:0,requestId:0n,metadata:{handlers:[]},payload:new Uint8Array()})
   await vi.waitFor(()=>expect(frames[0]?.kind).toBe(13))
   await channel.send({kind:3,mode:1,requestId:1n,metadata:{operation:'echo.bytes',timeoutMs:5000},payload:Uint8Array.of(0,255)})
   await vi.waitFor(()=>expect(frames[1]?.payload).toEqual(Uint8Array.of(0,255)))
  }finally{await channel.close();await host.stop()}
 }finally{await production.close()}
},120000)

it('bounds Go streams across sessions and releases their leases on disconnect',async()=>{
 const production=await prepareProduction()
 try{
  const host=await production.start(),clients=await Promise.all(['a','b','c'].map(id=>connectSymmetricBridge(host.connection,new BridgeRegistry(),id.repeat(32))))
  try{
   await Promise.all(clients.map(client=>client.ready()))
   for(const client of clients.slice(0,2))for(let i=0;i<32;i++)client.stream('echo.stream',{timeoutMs:30000}).on('error',()=>{})
   // Observe admission out of band: a unary barrier on one socket could steal
   // the final execution slot while OPENs on the other socket are arriving.
   await vi.waitFor(async()=>expect(await host.control('stats')).toMatchObject({streams:64,executions:64}),{timeout:5000})
   const refused=clients[2]!.stream('echo.stream'),failed=once(refused,'error')
   expect((await failed)[0]).toMatchObject({kind:'overload',code:'STREAMS'})
   await clients[0]!.close();await clients[1]!.close()
   await vi.waitFor(async()=>expect(await clients[2]!.callBytes('echo.bytes',Uint8Array.of(7))).toEqual(Uint8Array.of(7)))
   const stream=clients[2]!.stream('echo.stream');stream.end(Uint8Array.of(9))
   const result:Buffer[]=[];for await(const data of stream)result.push(data)
   await finished(stream,{cleanup:true});expect(Buffer.concat(result)).toEqual(Buffer.from([9]))
  }finally{await Promise.all(clients.map(client=>client.close()));await host.stop()}
 }finally{await production.close()}
},120000)

it('preserves a remote stream business error instead of reporting caller cancellation to Go',async()=>{
 const production=await prepareProduction()
 try{
  const host=await production.start(),registry=new BridgeRegistry()
  registry.registerStream('node.failure',async()=>{throw new Error('private business detail')})
  const client=await connectSymmetricBridge(host.connection,registry,'f'.repeat(32))
  try{await client.ready();expect(await client.callJson('callback.error',null)).toEqual({failed:true,cancelled:false})}
  finally{await client.close();await host.stop()}
 }finally{await production.close()}
},120000)

it('cancels a blocked Go stream and preserves the authenticated session for new calls',async()=>{
 const production=await prepareProduction()
 try{
  const host=await production.start(),client=await connectSymmetricBridge(host.connection,new BridgeRegistry(),'d'.repeat(32))
  try{
   await client.ready();const controller=new AbortController(),stream=client.stream('echo.stream',{signal:controller.signal})
   const failure=once(stream,'error');stream.write(Buffer.alloc(65536));controller.abort()
   expect((await failure)[0].kind).toBe('cancelled')
   expect(await client.callBytes('echo.bytes',Uint8Array.of(5))).toEqual(Uint8Array.of(5))
   const timeout=client.stream('echo.stream',{timeoutMs:50}),timed=once(timeout,'error')
   expect((await timed)[0].kind).toBe('timeout')
   expect(await client.callJson('echo.json',{after:true})).toEqual({after:true})
  }finally{await client.close();await host.stop()}
 }finally{await production.close()}
},120000)

it('pins real Go callbacks to their initiating Node session instead of the latest connection',async()=>{
 const production=await prepareProduction()
 try{
  const host=await production.start(),registryA=new BridgeRegistry(),registryB=new BridgeRegistry()
  let callbacks=0
  registryA.registerJson('node.echo',async input=>{callbacks++;return {node:'a',input}})
  registryB.registerJson('node.echo',async input=>{callbacks++;return {node:'b',input}})
  registryA.registerBytes('node.bytes',async bytes=>bytes);registryB.registerBytes('node.bytes',async bytes=>bytes)
  const a=await connectSymmetricBridge(host.connection,registryA,'a'.repeat(32)),b=await connectSymmetricBridge(host.connection,registryB,'b'.repeat(32))
  try{
   await Promise.all([a.ready(),b.ready()])
   expect(await Promise.all([a.callJson('callback.json',{caller:'a'}),b.callJson('callback.json',{caller:'b'})])).toEqual([{node:'a',input:{caller:'a'}},{node:'b',input:{caller:'b'}}])
   expect(await a.callBytes('callback.bytes',Uint8Array.of(0,128,255))).toEqual(Uint8Array.of(0,128,255))
   await expect(a.callBytes('background.bytes',new Uint8Array())).rejects.toMatchObject({kind:'business'})
   expect(callbacks).toBe(2)
  }finally{await a.close();await b.close();await host.stop()}
 }finally{await production.close()}
},120000)

it('moves real Go and reverse Node streams beyond one MiB with half close and terminal acknowledgement',async()=>{
 const production=await prepareProduction()
 try{
  const host=await production.start(),registry=new BridgeRegistry()
  registry.registerStream('node.stream',async stream=>{for await(const data of stream){await new Promise<void>((resolve,reject)=>stream.write(data,error=>error?reject(error):resolve()))}})
  const client=await connectSymmetricBridge(host.connection,registry,'b'.repeat(32))
  try{
   await client.ready()
   for(const operation of ['echo.stream','callback.stream']){
    try {
    const payload=Buffer.alloc(2*1024*1024+17,37),stream=client.stream(operation),parts:Buffer[]=[]
    stream.end(payload)
    for await(const part of stream)parts.push(part)
    await finished(stream,{cleanup:true})
    expect(Buffer.concat(parts)).toEqual(payload)
    }catch(error){throw new Error(operation+': '+String(error)+'\n'+host.diagnostic())}
   }
  }finally{await client.close();await host.stop()}
 }finally{await production.close()}
},120000)
