import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { expect, it, vi } from 'vitest'
import type { IpcFrame } from '@nexusmc-cn/polyroute-shared'
import { IpcBridgeError } from '../../../src/bridge/ipc/error.js'
import { CreditDuplex, SessionBudget } from '../../../src/bridge/ipc/stream.js'

function pair() {
 const leftFrames:IpcFrame[]=[],rightFrames:IpcFrame[]=[]
 const leftBudget=new SessionBudget(),rightBudget=new SessionBudget()
 let left:CreditDuplex,right:CreditDuplex
 function deliver(stream:CreditDuplex,frame:IpcFrame){
  if(stream.destroyed)return
  if(frame.kind===8)stream.receiveData(frame.payload)
  else if(frame.kind===9)stream.receiveCredit(frame.metadata!.bytes as number)
  else if(frame.kind===10)stream.receiveHalfClose()
 }
 left=new CreditDuplex({requestId:1n,budget:leftBudget,send:async frame=>{leftFrames.push(frame);queueMicrotask(()=>deliver(right,frame))}})
 right=new CreditDuplex({requestId:1n,budget:rightBudget,send:async frame=>{rightFrames.push(frame);queueMicrotask(()=>deliver(left,frame))}})
 const errors:Error[]=[];left.on('error',error=>errors.push(error));right.on('error',error=>errors.push(error))
 return {left,right,leftFrames,rightFrames,leftBudget,rightBudget,errors,close(){left.shutdown();right.shutdown()}}
}
it('returns credit only after byte consumption and stalls a paused reader at 64 KiB',async()=>{
 const p=pair()
 try{
  let written=false;p.left.write(Buffer.alloc(131072,7),()=>{written=true})
  await vi.waitFor(()=>expect(p.right.readableLength).toBe(65536))
  expect(p.rightFrames.filter(frame=>frame.kind===9)).toHaveLength(0)
  expect(written).toBe(false)
  p.right.read(0);expect(p.rightFrames).toHaveLength(0)
  expect((p.right.read(32768) as Buffer).length).toBe(32768)
  await vi.waitFor(()=>expect(p.leftFrames.filter(frame=>frame.kind===8).reduce((sum,frame)=>sum+frame.payload.length,0)).toBe(98304))
  expect(p.right.readableLength).toBe(65536)
  while(p.right.read()!==null){}
  await vi.waitFor(()=>expect(written).toBe(true))
  while(p.right.read()!==null){}
  expect(p.leftBudget.usedBytes).toBe(65536)
 }finally{p.close()}
})
it('keeps promised receive credit available when later calls fill the shared budget',()=>{
 const budget=new SessionBudget(),stream=new CreditDuplex({requestId:1n,budget,send:async()=>{}})
 try{
  expect(budget.reserve(8*1024*1024-65536+1)).toBe(false)
  expect(budget.reserve(8*1024*1024-65536)).toBe(true)
  expect(()=>stream.receiveData(Buffer.alloc(65536,7))).not.toThrow()
  expect((stream.read() as Buffer)).toEqual(Buffer.alloc(65536,7))
  expect(budget.availableBytes).toBe(0)
  budget.release(8*1024*1024-65536)
 }finally{stream.shutdown()}
 expect(budget.usedBytes).toBe(0)
})
it('supports more than one MiB and a reply after the initiator half closes',async()=>{
 const p=pair()
 try{
  const count=2*1024*1024+17
  let total=0
  const reading=(async()=>{for await(const chunk of p.right){total+=chunk.length}return total})()
  const response=(async()=>{const chunks:Buffer[]=[];for await(const chunk of p.left)chunks.push(chunk);return Buffer.concat(chunks).toString()})()
  p.left.end(Buffer.alloc(count,9))
  await vi.waitFor(()=>expect({total,sent:p.leftFrames.filter(frame=>frame.kind===8).reduce((sum,frame)=>sum+frame.payload.length,0),received:p.right.readableLength,errors:p.errors.map(error=>error.message)}).toMatchObject({total:count,errors:[]}))
  expect(await reading).toBe(count)
  expect(p.left.destroyed).toBe(false)
  p.right.end(Buffer.from('reply after EOF'))
  expect(await response).toBe('reply after EOF')
  p.left.complete();p.right.complete()
  await Promise.all([finished(p.left,{cleanup:true}),finished(p.right,{cleanup:true})])
  expect(p.leftBudget.usedBytes+p.rightBudget.usedBytes).toBe(0)
  expect(p.errors).toEqual([])
 }finally{p.close()}
})
it('rejects repeated credit, duplicate half close and payload beyond the window',()=>{
 const p=pair()
 try{
  expect(()=>p.left.receiveCredit(1)).toThrow(/credit/i)
  p.right.receiveData(new Uint8Array(65536))
  expect(()=>p.right.receiveData(Uint8Array.of(1))).toThrow(/credit|window/i)
  p.right.receiveHalfClose()
  expect(()=>p.right.receiveHalfClose()).toThrow(/half|close/i)
 }finally{p.close()}
})
it('bounds application writes and releases all reservations on cancellation',async()=>{
 const p=pair()
 try{
  const callback=vi.fn()
  p.left.write(Buffer.alloc(131072),callback)
  await vi.waitFor(()=>expect(p.right.readableLength).toBe(65536))
  const closed=new Promise<void>(resolve=>p.left.once('close',resolve))
  p.left.destroy(new IpcBridgeError('cancelled','cancel write'))
  await closed
  await vi.waitFor(()=>expect(callback).toHaveBeenCalled())
  expect(p.leftBudget.usedBytes).toBe(0)
  expect(p.leftFrames.filter(frame=>frame.kind===6)).toHaveLength(1)
  const oversized=new CreditDuplex({requestId:3n,budget:new SessionBudget(),send:async()=>{}})
  const failed=once(oversized,'error')
  expect(oversized.write(Buffer.alloc(8388609))).toBe(false)
  expect((await failed)[0].kind).toBe('overload')
 }finally{p.close()}
})
