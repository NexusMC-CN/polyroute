import { performance } from 'node:perf_hooks'
import type { FastifyInstance } from 'fastify'
import { IPC_HEADER_BYTES, IPC_MAX_METADATA_BYTES, parseIpcBridgeConnection, type IpcBridgeConnection } from '@nexusmc-cn/polyroute-shared'
import { removedGoBridgeRequest, type GoBridgeClient } from './client.js'
import { connectIpcGoBridge, invokePreparedIpcCall, prepareIpcCall, type IpcCallOptions, type PreparedIpcCall } from './ipc/client.js'
import { IpcBridgeError } from './ipc/error.js'
import { IpcQueue } from './ipc/queue.js'
import { connectSymmetricBridge, type SymmetricBridgeClient } from './ipc/symmetric.js'
import { BridgeRegistry, type JsonBridgeHandler, type BytesBridgeHandler, type StreamBridgeHandler } from './ipc/registry.js'
import type { Duplex } from 'node:stream'

export interface ManagedGoBridgeClient extends GoBridgeClient {
  stream(operation:string, options?:IpcCallOptions):Duplex
  registerJson(operation:string, handler:JsonBridgeHandler):void
  registerBytes(operation:string, handler:BytesBridgeHandler):void
  registerStream(operation:string, handler:StreamBridgeHandler):void
}
declare module 'fastify' { interface FastifyInstance { polyrouteGo?: ManagedGoBridgeClient } }
interface BridgeSession { client?: GoBridgeClient | SymmetricBridgeClient; lost: boolean }
interface RuntimeBridgeState {
  nodeInstanceId?: string
  registry: BridgeRegistry
  ready: boolean
  authenticationTimer?: ReturnType<typeof setTimeout>
  target: IpcBridgeConnection
  current: BridgeSession
  closed: boolean
  epoch: number
  failures: number
  retryAt: number
  pending: Set<Promise<BridgeSession>>
  openingControllers: Set<AbortController>
  recovery?: { epoch: number; opening: Promise<BridgeSession>; controller: AbortController }
  replacementPending?: Promise<void>
  replacements: Promise<void>
  waiters: Set<() => void>
  queue: IpcQueue<object>
  closing?: Promise<void>
  close(): Promise<void>
}
const connections = new WeakMap<FastifyInstance, RuntimeBridgeState>()
function unavailable(message = 'Runtime Go Bridge is closed'): IpcBridgeError { return new IpcBridgeError('unavailable', message) }

async function openSession(state:RuntimeBridgeState, connection: IpcBridgeConnection, signal: AbortSignal): Promise<BridgeSession> {
  const session: BridgeSession = { lost: false }
  const lost=()=>{session.lost=true;if(state.current===session)scheduleAuthentication(state)}
  session.client = state.nodeInstanceId
    ? await connectSymmetricBridge(connection,state.registry,state.nodeInstanceId,lost,signal)
    : await connectIpcGoBridge(connection,lost,signal)
  if(state.ready && state.nodeInstanceId) await (session.client as SymmetricBridgeClient).ready()
  Object.defineProperty(session.client, 'request', { value: removedGoBridgeRequest })
  if (session.lost) { await session.client.close(); throw unavailable() }
  return session
}
function scheduleAuthentication(state:RuntimeBridgeState):void{
  if(state.closed||!state.ready||!state.nodeInstanceId||!state.current.lost||state.authenticationTimer)return
  state.authenticationTimer=setTimeout(()=>{
    state.authenticationTimer=undefined
    if(state.closed||!state.current.lost)return
    void recover(state).catch(()=>{}).finally(()=>scheduleAuthentication(state))
  },Math.max(0,Math.ceil(state.retryAt-performance.now())))
  state.authenticationTimer.unref()
}
function trackedOpen(state: RuntimeBridgeState, connection: IpcBridgeConnection, controller = new AbortController()): Promise<BridgeSession> {
  state.openingControllers.add(controller)
  const opening = openSession(state, connection, controller.signal); state.pending.add(opening)
  void opening.finally(() => { state.pending.delete(opening); state.openingControllers.delete(controller) }).catch(() => {})
  return opening
}

/** Install only after authenticating; native plugins can call it during boot. */
export async function installRuntimeBridge(app: FastifyInstance, value: IpcBridgeConnection, nodeInstanceId?:string): Promise<void> {
  if (connections.has(app)) throw new Error('Runtime Go Bridge is already installed')
  const target = parseIpcBridgeConnection(value)
  if(nodeInstanceId!==undefined&&!/^[a-f0-9]{32}$/.test(nodeInstanceId))throw new Error('Invalid Node instance identity')
  const state: RuntimeBridgeState = {
    nodeInstanceId,registry:new BridgeRegistry(),ready:false,
    target, current: { lost: true }, closed: false, epoch: 0, failures: 0, retryAt: 0, pending: new Set(), openingControllers: new Set(), replacements: Promise.resolve(), waiters: new Set(), queue: new IpcQueue(),
    close() {
      if (state.closing) return state.closing
      state.closed = true; state.epoch++
      clearTimeout(state.authenticationTimer)
      for (const controller of state.openingControllers) controller.abort()
      for (const stop of state.waiters) stop()
      state.closing = Promise.allSettled([state.current.client?.close(), ...[...state.pending].map(opening => opening.then(session => session.client!.close())), state.replacements]).then(() => {})
      return state.closing
    },
  }
  app.addHook('onClose', () => state.close())
  app.addHook('onReady',async()=>{
    state.registry.freeze()
    if(state.current.lost)throw unavailable('Bridge lost before Runtime readiness')
    if(state.current.client&&'ready' in state.current.client)await state.current.client.ready()
    if(state.current.lost)throw unavailable('Bridge lost during Runtime readiness')
    state.ready=true
  })
  connections.set(app, state)
  const session = await trackedOpen(state, target)
  if (state.closed) { await session.client!.close(); throw unavailable() }
  state.current = session
  const register=()=>{if(!state.nodeInstanceId||state.closed)throw new Error('Bridge callbacks require a managed Node instance')}
  const facade: ManagedGoBridgeClient = {
    registerJson:(name,handler)=>{register();state.registry.registerJson(name,handler)},
    registerBytes:(name,handler)=>{register();state.registry.registerBytes(name,handler)},
    registerStream:(name,handler)=>{register();state.registry.registerStream(name,handler)},
    stream:(name,options)=>{
      if(state.closed)throw unavailable()
      if(state.current.lost){void recover(state).catch(()=>{});throw unavailable('Bridge is reconnecting; open a new stream after authentication')}
      if(!state.current.client||!('stream' in state.current.client))throw new IpcBridgeError('input','Bridge streams require a managed Node instance')
      return state.current.client.stream(name,options)
    },
    callJson: (operation, input, options) => invoke(state, operation, 0, input, options),
    callBytes: (operation, input, options) => invoke(state, operation, 1, input, options),
    close: () => state.close(),
  }
  Object.defineProperty(facade, 'request', { value: removedGoBridgeRequest })
  app.decorate('polyrouteGo', facade)
}

function invoke(state: RuntimeBridgeState, operation: string, mode: number, input: unknown, options: IpcCallOptions = {}): Promise<any> {
  if (state.closed) return Promise.reject(unavailable())
  if (!state.current.lost) return mode === 0 ? state.current.client!.callJson(operation, input as any, options) : state.current.client!.callBytes(operation, input as Uint8Array, options)
  let call: PreparedIpcCall
  try {
    if (!state.queue.hasWaitingCapacity) throw new IpcBridgeError('overload', 'IPC waiting queue full')
    call = prepareIpcCall(operation, mode, input, options, state.target.requestTimeoutMs, state.queue.availableBytes)
    if (state.closed) throw unavailable()
  } catch (error) { return Promise.reject(error instanceof IpcBridgeError ? error : new IpcBridgeError('input', (error as Error).message)) }
  return new Promise((resolve, reject) => {
    let waiting = true, payload: PreparedIpcCall | undefined = call
    const signal = call.signal, record = {}
    function cleanup(): void {
      waiting = false; payload = undefined; clearTimeout(timer); signal?.removeEventListener('abort', abort)
      state.waiters.delete(close); state.queue.cancelQueued(record)
    }
    function fail(error: Error): void { if (waiting) { cleanup(); reject(error) } }
    const abort = () => fail(new IpcBridgeError('cancelled', 'IPC call cancelled'))
    const close = () => fail(unavailable())
    const timer = setTimeout(() => fail(new IpcBridgeError('timeout', 'IPC call deadline exceeded')), Math.max(1, call.deadline - performance.now()))
    if (!state.queue.enqueue(record, IPC_HEADER_BYTES + IPC_MAX_METADATA_BYTES + call.payload.byteLength)) { cleanup(); reject(new IpcBridgeError('overload', 'IPC admission rejected')); return }
    state.waiters.add(close); signal?.addEventListener('abort', abort, { once: true })
    void recover(state).then(async recovered => {
      if (!waiting) return
      // If replacement won before this new operation was handed to a client,
      // route it once through the now-current session. No call was sent yet.
      const session = recovered === state.current && !recovered.lost
        ? recovered
        : !state.current.lost ? state.current : await recover(state)
      if (!waiting) return
      const prepared = payload!
      cleanup()
      if (state.closed) { reject(unavailable()); return }
      // No transport/business failure below this boundary is replayed.
      invokePreparedIpcCall(session.client!, prepared).then(resolve, reject)
    }, error => fail(error))
  })
}

async function recover(state: RuntimeBridgeState): Promise<BridgeSession> {
  if (state.closed) throw unavailable()
  if (!state.current.lost) return state.current
  if (state.replacementPending) {
    try { await state.replacementPending } catch { /* Authentication failure keeps the last successful target. */ }
    if (state.closed) throw unavailable()
    if (!state.current.lost) return state.current
  }
  if (state.recovery?.epoch === state.epoch) return state.recovery.opening
  if (performance.now() < state.retryAt) throw unavailable('Bridge recovery is in backoff')
  const epoch = state.epoch, target = state.target, controller = new AbortController()
  const opening = (async () => {
    try {
      const next = await trackedOpen(state, target, controller)
      if (state.closed || state.epoch !== epoch) { await next.client!.close(); throw unavailable('Bridge recovery was superseded') }
      const previous = state.current
      state.current = next; state.failures = 0; state.retryAt = 0
      await previous.client?.close()
      return next
    } catch (error) {
      if (!state.closed && state.epoch === epoch) {
        state.retryAt = performance.now() + Math.min(1000 * 2 ** state.failures, 30000)
        state.failures = Math.min(state.failures + 1, 5)
      }
      throw error
    }
  })()
  const recovery = { epoch, opening, controller }; state.recovery = recovery
  try { return await opening }
  finally { if (state.recovery === recovery) state.recovery = undefined }
}

/** Serialize replacement, authenticate first, and retain the old client on failure. */
export async function updateRuntimeBridge(app: FastifyInstance, value: unknown): Promise<void> {
  const state = connections.get(app)
  if (value === null && !state) return
  if (!state) throw new Error('Runtime has no configured Go Bridge')
  if (state.closed) throw unavailable()
  const connection = parseIpcBridgeConnection(value)
  if (connection.gatewayArtifactId !== state.target.gatewayArtifactId) throw new Error('Cannot reconnect Node to a different Gateway artifact')
  state.epoch++; state.recovery?.controller.abort()
  const replacement = state.replacements.catch(() => {}).then(async () => {
    if (state.closed) throw unavailable()
    const next = await trackedOpen(state, connection)
    if (state.closed) { await next.client!.close(); throw unavailable() }
    const previous = state.current
    state.current = next; state.target = connection; state.failures = 0; state.retryAt = 0
    await previous.client?.close()
  })
  state.replacements = replacement; state.replacementPending = replacement
  try { await replacement }
  finally { if (state.replacementPending === replacement) state.replacementPending = undefined }
}
