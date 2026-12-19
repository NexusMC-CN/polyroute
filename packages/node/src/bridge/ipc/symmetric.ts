import { performance } from 'node:perf_hooks'
import { IPC_MAX_PAYLOAD_BYTES, IPC_MAX_REQUEST_ID, type IpcBridgeConnection, type IpcFrame } from '@nexusmc-cn/polyroute-shared'
import { connectIpcGoBridge, prepareIpcCall, type IpcCallOptions, type IpcGoBridgeClient } from './client.js'
import { openNegotiatedIpcConnection, type IpcChannel } from './connection.js'
import { IpcBridgeError, type IpcErrorKind } from './error.js'
import { assertPlainJson, encodePlainJson, snapshotBytes } from './json.js'
import { BridgeRegistry } from './registry.js'
import { CreditDuplex, SessionBudget } from './stream.js'

export interface SymmetricBridgeClient extends IpcGoBridgeClient {
  readonly version: 2 | 3
  ready(): Promise<void>
  stream(operation: string, options?: IpcCallOptions): CreditDuplex
}
interface InboundUnary { controller: AbortController; responded: boolean; timer: ReturnType<typeof setTimeout>; mode: number }
interface StreamCall {
  id: bigint; incoming: boolean; stream: CreditDuplex; opened: Promise<void>; controller: AbortController
  cancelled: boolean; handlerDone: boolean; terminalSent: boolean; receivedTerminal: boolean; failed: boolean; headerHeld: boolean
  pendingWrites:number; drained?:()=>void
  timer?: ReturnType<typeof setTimeout>; signal?: AbortSignal; abort?: () => void
}
const empty = new Uint8Array()
const headerCost = 4120
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const noMetadata = (value: Record<string,unknown> | undefined) => value === undefined || Object.keys(value).length === 0
function protocol(message: string): IpcBridgeError { return new IpcBridgeError('protocol', message) }
function requestMetadata(frame: IpcFrame): { operation: string; timeoutMs: number } {
  const data = frame.metadata
  if (!data || Object.keys(data).sort().join(',') !== 'operation,timeoutMs' || typeof data.operation !== 'string'
    || data.operation.length > 128 || !/^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/.test(data.operation)
    || !Number.isSafeInteger(data.timeoutMs) || (data.timeoutMs as number) < 1 || (data.timeoutMs as number) > 30000) throw protocol('Invalid Bridge call metadata')
  return data as { operation: string; timeoutMs: number }
}
function errorFrame(frame: IpcFrame): IpcBridgeError {
  const data=frame.metadata
  if (!data || Object.keys(data).sort().join(',') !== 'code,kind,message' || frame.payload.length || typeof data.kind !== 'string'
    || !['input','business','cancelled','timeout','overload','unavailable'].includes(data.kind) || typeof data.code !== 'string' || data.code.length > 64
    || typeof data.message !== 'string' || data.message.length > 512) throw protocol('Invalid Bridge stream error')
  return new IpcBridgeError(data.kind as IpcErrorKind, data.message, data.code)
}

/** One authenticated session owns all IDs, callbacks and logical byte streams. */
export async function connectSymmetricBridge(connection: IpcBridgeConnection, registry: BridgeRegistry, nodeInstanceId: string, onUnavailable?: (error: IpcBridgeError) => void, signal?: AbortSignal): Promise<SymmetricBridgeClient> {
  const budget=new SessionBudget(), incoming=new Map<bigint,InboundUnary>(), streams=new Map<bigint,StreamCall>(), retired=new Set<bigint>()
  let channel:IpcChannel|undefined, base:IpcGoBridgeClient|undefined, closed=false, ready=false, next=0n,lastRemote=0n
  let readyFlight:Promise<void>|undefined, resolveReady:(()=>void)|undefined,rejectReady:((error:Error)=>void)|undefined,readyTimer:ReturnType<typeof setTimeout>|undefined
  function remember(id:bigint):void {retired.add(id);if(retired.size>128)retired.delete(retired.values().next().value!)}
  function stopStreamTimer(call:StreamCall):void {clearTimeout(call.timer);if(call.abort)call.signal?.removeEventListener('abort',call.abort);call.abort=undefined}
  function removeStream(call:StreamCall):void {
    if(!streams.delete(call.id))return
    stopStreamTimer(call);if(call.headerHeld){call.headerHeld=false;budget.release(headerCost)}
    remember(call.id)
  }
  function fail(error:IpcBridgeError,notify=true):void {
    if(closed)return;closed=true;clearTimeout(readyTimer);rejectReady?.(error)
    for(const call of incoming.values()){clearTimeout(call.timer);call.controller.abort(error)}
    for(const call of [...streams.values()]){if(!call.receivedTerminal){call.controller.abort(error);call.stream.shutdown(error)}removeStream(call)}
    void base?.close().catch(()=>{});void channel?.close().catch(()=>{})
    if(notify){try{onUnavailable?.(error)}catch{}}
  }
  function send(frame:IpcFrame):Promise<void>{
    if(closed||!channel)return Promise.reject(new IpcBridgeError('unavailable','Bridge session closed'))
    return channel.send(frame).catch(error=>{fail(new IpcBridgeError('unavailable','Bridge session write failed'));throw error})
  }
  function quiet(frame:IpcFrame):void {void send(frame).catch(()=>{})}
  function terminal(call:StreamCall,frame:IpcFrame,completed?:()=>void):void {const write=()=>{void send(frame).then(()=>completed?.()).catch(()=>{})};if(call.pendingWrites)call.drained=write;else write()}
  function failure(id:bigint,mode:number,kind:IpcErrorKind,code:string,call?:StreamCall):void {const frame={kind:5,mode,requestId:id,metadata:{kind,code,message:'Bridge operation failed: '+code},payload:empty};if(call)terminal(call,frame);else quiet(frame)}
  function allocate():bigint {
    const step=channel?.version===3?2n:1n
    const id=next===0n?1n:next+step
    if(id>IPC_MAX_REQUEST_ID)throw protocol('Bridge request ID exhausted')
    next=id;return id
  }
  function newRemote(frame:IpcFrame):void {
    if(frame.requestId%2n!==0n||frame.requestId<=lastRemote)throw protocol('Invalid reverse Bridge request ID')
    lastRemote=frame.requestId
  }
  function finishStreamError(call:StreamCall,kind:IpcErrorKind,code:string):void {
    if(call.terminalSent)return
    call.cancelled=true;call.failed=true;call.terminalSent=true;stopStreamTimer(call)
    call.controller.abort(new IpcBridgeError(kind,'Bridge stream cancelled',code));call.stream.shutdown()
    failure(call.id,2,kind,code,call)
  }
  function finishIncomingStream(call:StreamCall):void {
    if(!call.incoming||!call.handlerDone||!call.stream.halvesClosed||!call.stream.writableFinished||call.terminalSent||closed)return
    call.terminalSent=true;stopStreamTimer(call);terminal(call,{kind:11,mode:2,requestId:call.id,payload:empty})
  }
  function createStream(id:bigint,inbound:boolean,timeoutMs:number,held:boolean,callSignal?:AbortSignal):StreamCall {
    const call={} as StreamCall
    Object.assign(call,{id,incoming:inbound,opened:Promise.resolve(),pendingWrites:0,controller:new AbortController(),cancelled:false,handlerDone:false,terminalSent:false,receivedTerminal:false,failed:false,headerHeld:held,signal:callSignal})
    call.stream=new CreditDuplex({requestId:id,budget,send:async frame=>{
      if(frame.kind===6&&inbound)return
      call.pendingWrites++
      try{await call.opened;await send(frame)}
      finally{if(--call.pendingWrites===0){const drained=call.drained;call.drained=undefined;drained?.()}}
    },onHalfClose:()=>finishIncomingStream(call),onCancel:error=>{
      call.cancelled=true;stopStreamTimer(call);call.controller.abort(error)
      if(inbound)finishStreamError(call,error instanceof IpcBridgeError&&(error.kind==='cancelled'||error.kind==='timeout')?error.kind:'business','HANDLER')
    }})
    if(inbound){call.stream.on('error',()=>{});call.stream.on('finish',()=>finishIncomingStream(call))}
    streams.set(id,call)
    const abort=(kind:'cancelled'|'timeout')=>{
      if(inbound)finishStreamError(call,kind,'CONTEXT')
      else call.stream.destroy(new IpcBridgeError(kind,'Bridge stream '+kind))
    }
    call.timer=setTimeout(()=>abort('timeout'),timeoutMs)
    call.abort=()=>abort('cancelled');callSignal?.addEventListener('abort',call.abort,{once:true})
    return call
  }
  function receiveUnary(frame:IpcFrame,operation:string,timeoutMs:number):void {
    const entry=registry.get(operation)
    if(!entry||entry.mode!==frame.mode||entry.mode===2){failure(frame.requestId,frame.mode,'input','OPERATION');remember(frame.requestId);return}
    const cost=headerCost+frame.payload.length
    if(incoming.size>=64||!budget.reserve(cost)){failure(frame.requestId,frame.mode,'overload','CAPACITY');remember(frame.requestId);return}
    if(!registry.acquireExecution()){budget.release(cost);failure(frame.requestId,frame.mode,'overload','EXECUTION');remember(frame.requestId);return}
    const controller=new AbortController()
    const call:InboundUnary={controller,responded:false,mode:frame.mode,timer:setTimeout(()=>cancel('timeout'),timeoutMs)}
    incoming.set(frame.requestId,call)
    function cancel(kind:'timeout'|'cancelled'):void {
      controller.abort(new IpcBridgeError(kind,'Bridge callback cancelled'))
      if(!call.responded){call.responded=true;failure(frame.requestId,frame.mode,kind,'CONTEXT')}
    }
    const execute=async()=>{
      let inputHeld=true,outputHeld=0,released=false
      const releaseExecution=()=>{if(!released){released=true;registry.releaseExecution()}}
      try{
        let value:unknown
        try{value=frame.mode===0?JSON.parse(utf8.decode(frame.payload)):frame.payload;if(frame.mode===0)assertPlainJson(value)}catch{throw new IpcBridgeError('input','Invalid callback input')}
        const output=entry.mode===0?await entry.handler(value as any,{signal:controller.signal}):await entry.handler(value as Uint8Array,{signal:controller.signal})
        releaseExecution();clearTimeout(call.timer)
        if(call.responded||closed)return
        const payload=entry.mode===0?encodePlainJson(output,IPC_MAX_PAYLOAD_BYTES):snapshotBytes(output)
        if(!budget.reserve(payload.length))throw new IpcBridgeError('overload','Callback response capacity exceeded')
        outputHeld=payload.length;budget.release(cost);inputHeld=false;call.responded=true
        await send({kind:4,mode:frame.mode,requestId:frame.requestId,metadata:{},payload})
      }catch(error){
        releaseExecution()
        if(!call.responded&&!closed){call.responded=true;failure(frame.requestId,frame.mode,error instanceof IpcBridgeError&&['input','overload'].includes(error.kind)?error.kind:'business','HANDLER')}
      }finally{releaseExecution();clearTimeout(call.timer);if(inputHeld)budget.release(cost);budget.release(outputHeld);incoming.delete(frame.requestId);remember(frame.requestId)}
    }
    void execute()
  }
  function receiveOpen(frame:IpcFrame,operation:string,timeoutMs:number):void {
    if(streams.size>=32)throw protocol('Peer exceeded Bridge stream quota')
    const held=budget.reserve(headerCost),call=createStream(frame.requestId,true,timeoutMs,held),entry=registry.get(operation)
    if(!held||!call.stream.admitted){finishStreamError(call,'overload','CAPACITY');return}
    if(!entry||entry.mode!==2){finishStreamError(call,'input','OPERATION');return}
    if(!registry.acquireExecution()){finishStreamError(call,'overload','EXECUTION');return}
    const execute=async()=>{
      try{
        await entry.handler(call.stream,{signal:call.controller.signal})
        if(call.cancelled||closed)return
        call.handlerDone=true;if(!call.stream.writableEnded)call.stream.end();finishIncomingStream(call)
      }catch{if(!closed)finishStreamError(call,'business','HANDLER')}
      finally{registry.releaseExecution()}
    }
    void execute()
  }
  function receiveStream(frame:IpcFrame,call:StreamCall):void {
    if(frame.kind===6){
      if(frame.mode!==0||frame.metadata!==undefined||frame.payload.length)throw protocol('Invalid stream cancel')
      if(!call.incoming)throw protocol('Callee cannot cancel a Bridge opener')
      finishStreamError(call,'cancelled','CONTEXT');return
    }
    if(frame.mode!==2)throw protocol('Invalid stream mode')
    if(frame.kind===8){if(frame.metadata!==undefined)throw protocol('Invalid DATA metadata');call.stream.receiveData(frame.payload,call.cancelled);return}
    if(frame.kind===9){if(!frame.metadata||Object.keys(frame.metadata).join(',')!=='bytes')throw protocol('Invalid CREDIT metadata');call.stream.receiveCredit(frame.metadata.bytes as number,call.cancelled);return}
    if(frame.kind===10){if(frame.metadata!==undefined)throw protocol('Invalid HALF_CLOSE metadata');call.stream.receiveHalfClose(call.cancelled);return}
    if(frame.kind===11&&frame.metadata?.ack===true){
      if(!call.incoming||!call.terminalSent||Object.keys(frame.metadata).join(',')!=='ack')throw protocol('Unexpected stream terminal acknowledgement')
      if(call.failed)call.stream.shutdown();else call.stream.complete()
      removeStream(call);return
    }
    if(call.incoming||frame.kind!==11&&frame.kind!==5)throw protocol('Unexpected stream terminal frame')
    if(call.receivedTerminal)throw protocol('Duplicate stream terminal frame')
    if(frame.kind===5){const error=errorFrame(frame);call.receivedTerminal=true;call.cancelled=true;call.stream.shutdown(error)}
    else{if(!noMetadata(frame.metadata))throw protocol('Invalid END metadata');if(!call.cancelled)call.stream.complete();call.receivedTerminal=true}
    stopStreamTimer(call)
    terminal(call,{kind:11,mode:2,requestId:call.id,metadata:{ack:true},payload:empty},()=>removeStream(call))
  }
  function receive(frame:IpcFrame):boolean {
    if(!channel)throw protocol('Frame received before session authentication')
    if(channel.version===2)return false
    if(frame.kind===13){
      if(!resolveReady||ready||!noMetadata(frame.metadata))throw protocol('Unexpected Bridge ready acknowledgement')
      ready=true;clearTimeout(readyTimer);resolveReady();resolveReady=undefined;rejectReady=undefined;return true
    }
    if(frame.kind===3||frame.kind===7){
      if(!ready)throw protocol('Reverse call before Node handler readiness')
      newRemote(frame);const {operation,timeoutMs}=requestMetadata(frame)
      if(frame.kind===3)receiveUnary(frame,operation,timeoutMs);else receiveOpen(frame,operation,timeoutMs)
      return true
    }
    const stream=streams.get(frame.requestId)
    if(stream){receiveStream(frame,stream);return true}
    if(frame.kind===6){
      if(frame.mode!==0||frame.payload.length||frame.metadata!==undefined)throw protocol('Invalid callback cancellation')
      const call=incoming.get(frame.requestId)
      if(call){call.controller.abort(new IpcBridgeError('cancelled','Bridge callback cancelled'));if(!call.responded){call.responded=true;failure(frame.requestId,call.mode,'cancelled','CONTEXT')}return true}
      if(retired.has(frame.requestId))return true
      throw protocol('Unknown callback cancellation')
    }
    if(frame.mode===2||frame.kind>=7)throw protocol('Unknown stream request ID')
    return false
  }
  base=await connectIpcGoBridge(connection,error=>fail(error),signal,{budget,nextRequestId:allocate,receive,open:async(receiveFrame,onLost)=>{
    channel=await openNegotiatedIpcConnection(connection,receiveFrame,onLost,{nodeInstanceId},signal);return channel
  }})
  const closeBase=base.close.bind(base)
  const client=Object.assign(base,{
    get version(){return channel!.version},
    ready():Promise<void>{
      if(readyFlight)return readyFlight
      readyFlight=(async()=>{
        registry.freeze()
        if(closed)throw new IpcBridgeError('unavailable','Bridge session closed')
        if(registry.requiredCapabilities().some(capability=>!channel!.capabilities.includes(capability)))throw protocol('Missing required Node callback capability')
        if(channel!.version===2){ready=true;return}
        const acknowledged=new Promise<void>((resolve,reject)=>{resolveReady=resolve;rejectReady=reject})
        readyTimer=setTimeout(()=>fail(protocol('Bridge ready acknowledgement timed out')),2000)
        await Promise.all([send({kind:12,mode:0,requestId:0n,metadata:{handlers:registry.freeze()},payload:empty}),acknowledged])
      })().catch(error=>{fail(error instanceof IpcBridgeError?error:protocol('Invalid Node Bridge registry'));throw error})
      return readyFlight
    },
    stream(operation:string,options:IpcCallOptions={}):CreditDuplex{
      if(closed)throw new IpcBridgeError('unavailable','Bridge session closed')
      if(!channel!.capabilities.includes('stream-bytes'))throw protocol('Missing required stream capability')
      if(streams.size>=32)throw new IpcBridgeError('overload','Bridge session stream quota exceeded')
      const prepared=prepareIpcCall(operation,1,empty,options,connection.requestTimeoutMs,budget.availableBytes)
      if(!budget.reserve(headerCost))throw new IpcBridgeError('overload','Bridge session buffer capacity exceeded')
      const id=allocate(),call=createStream(id,false,Math.max(1,prepared.deadline-performance.now()),true,prepared.signal)
      if(!call.stream.admitted){call.stream.shutdown();removeStream(call);throw new IpcBridgeError('overload','Bridge receive window capacity exceeded')}
      call.opened=send({kind:7,mode:2,requestId:id,metadata:{operation,timeoutMs:Math.max(1,Math.floor(prepared.deadline-performance.now()))},payload:empty})
      void call.opened.catch(()=>{})
      return call.stream
    },
    async close():Promise<void>{fail(new IpcBridgeError('unavailable','Bridge session closed'),false);await closeBase()},
  })
  return client as SymmetricBridgeClient
}
