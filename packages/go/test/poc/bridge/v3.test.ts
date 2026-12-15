import { expect, it, vi } from 'vitest'
import { prepareProduction } from './production/support.js'
import { openNegotiatedIpcConnection } from '../../../../node/src/bridge/ipc/connection.js'
import type { IpcFrame } from '../../../../shared/src/bridge/ipc/frame.js'

it('validates v2 compatibility and shared v3 vectors against the production Go templates', async () => {
  const production = await prepareProduction()
  await production.close()
}, 120000)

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
