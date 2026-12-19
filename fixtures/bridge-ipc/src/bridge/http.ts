// Historical v1 fetch client snapshot at 0b48728, retained only for experiment tests.
// Production Node exports the async v2 IPC constructor and never imports this file.
import { randomBytes } from 'node:crypto'
import {
  assertBridgeJson, parseGoBridgeConnection, BRIDGE_TOKEN_HEADER, BRIDGE_ARTIFACT_HEADER,
  BRIDGE_PROTOCOL_HEADER, BRIDGE_ERROR_HEADER, BRIDGE_REQUEST_HEADER, BRIDGE_DEADLINE_HEADER,
  type GoBridgeConnection, type GoBridgeErrorKind,
} from '@nexusmc-cn/polyroute-shared'

export interface GoBridgeRequest {
  method: string
  path: string
  json?: unknown
  signal?: AbortSignal
  timeoutMs?: number
}
export interface GoBridgeClient {
  request(input: GoBridgeRequest): Promise<Response>
  close(): Promise<void>
}
export class GoBridgeError extends Error {
  readonly status?: number
  constructor(readonly kind: GoBridgeErrorKind, message: string, readonly response?: Response) {
    super(message)
    this.name = 'GoBridgeError'
    if (response) this.status = response.status
  }
}

/** One runtime owns one client; credentials never enter app configuration or artifacts. */
export function createGoBridgeClient(value: GoBridgeConnection): GoBridgeClient {
  const connection = Object.freeze(parseGoBridgeConnection(value))
  const pending = new Set<AbortController>()
  let closed = false
  return {
    async request(input) {
      if (closed) throw new GoBridgeError('unavailable', 'Go bridge client is closed')
      let body: string | undefined
      let url: URL
      const duration = input.timeoutMs ?? connection.requestTimeoutMs
      try {
        if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(input.method)
          || typeof input.path !== 'string' || !input.path.startsWith('/') || input.path.startsWith('//')
          || /[\\#\x00-\x20\x7f]/.test(input.path)) throw new Error('Invalid method or relative path')
        const path = input.path.split('?')[0]!
        if (!/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/.test(path)
          || path.split('/').some(part => part === '.' || part === '..') || path.startsWith('/__polyroute')) throw new Error('Invalid static bridge path')
        url = new URL(input.path, connection.endpoint)
        if (url.origin !== connection.endpoint || url.pathname !== path) throw new Error('Invalid bridge origin')
        if (!Number.isSafeInteger(duration) || duration < 1 || duration > connection.requestTimeoutMs) throw new Error('Invalid bridge deadline')
        if (Object.hasOwn(input, 'json')) {
          if (input.method === 'GET' || input.method === 'HEAD') throw new Error('GET and HEAD cannot carry JSON bodies')
          assertBridgeJson(input.json)
          body = JSON.stringify(input.json)
          if (Buffer.byteLength(body) > connection.maxRequestBodyBytes) throw new Error('Go bridge request exceeds body limit')
        }
      } catch (error) {
        throw new GoBridgeError('input', (error as Error).message)
      }
      const controller = new AbortController()
      let timedOut = false
      const cancel = () => controller.abort()
      input.signal?.addEventListener('abort', cancel, { once: true })
      if (input.signal?.aborted) controller.abort()
      pending.add(controller)
      const timer = setTimeout(() => { timedOut = true; controller.abort() }, duration)
      try {
        const response = await fetch(url, {
          method: input.method, body, signal: controller.signal, redirect: 'manual',
          headers: {
            [BRIDGE_TOKEN_HEADER]: connection.token, [BRIDGE_ARTIFACT_HEADER]: connection.gatewayArtifactId,
            [BRIDGE_PROTOCOL_HEADER]: '1', [BRIDGE_REQUEST_HEADER]: randomBytes(16).toString('hex'),
            [BRIDGE_DEADLINE_HEADER]: String(Date.now() + duration),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
        })
        if (response.headers.get(BRIDGE_ARTIFACT_HEADER) !== connection.gatewayArtifactId
          || response.headers.get(BRIDGE_PROTOCOL_HEADER) !== '1'
          || response.status >= 300 && response.status < 400) throw new GoBridgeError('protocol', 'Go bridge identity, protocol or redirect rejected')
        const chunks: Uint8Array[] = []
        let length = 0
        if (response.body) {
          const reader = response.body.getReader()
          try {
            for (;;) {
              const part = await reader.read()
              if (part.done) break
              length += part.value.byteLength
              if (length > connection.maxResponseBodyBytes) throw new GoBridgeError('protocol', 'Go bridge response exceeds body limit')
              chunks.push(part.value)
            }
          } finally { reader.releaseLock() }
        }
        const bytes = Buffer.concat(chunks, length)
        const empty = input.method === 'HEAD' || response.status === 204 || response.status === 205
        const buffered = new Response(empty ? null : bytes, { status: response.status, statusText: response.statusText, headers: response.headers })
        Object.defineProperty(buffered, 'url', { value: response.url })
        if (!response.ok) {
          const infra = response.headers.get(BRIDGE_ERROR_HEADER)
          const kind = infra === 'input' ? 'input' : infra === 'timeout' ? 'timeout' : infra ? 'protocol' : response.status === 400 ? 'input' : 'business'
          throw new GoBridgeError(kind, 'Go bridge returned HTTP ' + response.status, buffered)
        }
        if (!empty) {
          if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) throw new GoBridgeError('protocol', 'Go bridge response must be JSON')
          try { assertBridgeJson(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))) }
          catch { throw new GoBridgeError('protocol', 'Go bridge returned invalid or lossy JSON') }
        }
        return buffered
      } catch (error) {
        if (error instanceof GoBridgeError) throw error
        if (timedOut) throw new GoBridgeError('timeout', 'Go bridge deadline exceeded')
        if (input.signal?.aborted) throw new GoBridgeError('cancelled', 'Go bridge request cancelled')
        throw new GoBridgeError('unavailable', closed ? 'Go bridge client is closed' : 'Go bridge is unavailable')
      } finally {
        clearTimeout(timer)
        input.signal?.removeEventListener('abort', cancel)
        pending.delete(controller)
        controller.abort()
      }
    },
    async close() { closed = true; for (const controller of pending) controller.abort() },
  }
}
