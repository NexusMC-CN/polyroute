import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commitGenerationPointer, readCurrentGeneration, readGenerationPointer } from '../generation/pointer.js'

const activePath = (root: string) => join(root, '.polyroute', 'supervisor.json')

interface ActiveSupervisor { address: string; token: string; pid: number }

const currentPath = (root: string) => join(root, '.polyroute', 'current.json')
const previousPath = (root: string) => join(root, '.polyroute', 'previous.json')

export async function getPreviousGeneration(root: string): Promise<string> {
  try {
    const pointer = await readGenerationPointer(currentPath(root))
    if ('previousGenerationId' in pointer) {
      if (pointer.previousGenerationId) return pointer.previousGenerationId
      throw new Error('No previous generation is available')
    }
    // Compatibility only: new publications never update a second pointer file.
    const legacyId = await readCurrentGeneration(previousPath(root))
    if (legacyId === pointer.generationId) throw new Error('No previous generation is available')
    return legacyId
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new Error('No previous generation is available')
  }
}

export async function commitGeneration(root: string, generationId: string): Promise<(() => Promise<void>) | undefined> {
  return commitGenerationPointer(currentPath(root), generationId)
}

async function readActiveSupervisor(root: string): Promise<ActiveSupervisor | undefined> {
  const path = activePath(root)
  let source: string
  try {
    source = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
  const state: ActiveSupervisor = JSON.parse(source)
  if (!state || !/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(state.address)
    || !/^[A-Za-z0-9_-]{43}$/.test(state.token) || !Number.isSafeInteger(state.pid) || state.pid < 1) {
    throw new Error('Active supervisor state is invalid')
  }
  try {
    process.kill(state.pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    // Remove a stale record left by an unexpectedly terminated CLI process.
    if (await readFile(path, 'utf8').catch(() => undefined) === source) await rm(path, { force: true })
    return undefined
  }
  return state
}

export async function assertNoActiveSupervisor(root: string) {
  if (await readActiveSupervisor(root)) throw new Error('A PolyRoute supervisor is already running in this project')
}

function authorized(request: IncomingMessage, token: string): boolean {
  const supplied = request.headers['x-polyroute-supervisor-token']
  if (typeof supplied !== 'string') return false
  const left = Buffer.from(supplied)
  const right = Buffer.from(token)
  return left.length === right.length && timingSafeEqual(left, right)
}

export async function startSupervisorControl(
  root: string,
  rollback: (generationId: string) => Promise<string>,
): Promise<{ close(): Promise<void> }> {
  await assertNoActiveSupervisor(root)
  const token = randomBytes(32).toString('base64url')
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST' || request.url !== '/rollback' || !authorized(request, token)) {
        response.writeHead(404).end()
        return
      }
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 4096) {
          response.writeHead(413).end()
          return
        }
      }
      try {
        const value: unknown = JSON.parse(body)
        const generationId = typeof value === 'object' && value !== null && !Array.isArray(value)
          ? (value as { generationId?: unknown }).generationId
          : undefined
        if (typeof generationId !== 'string') throw new Error('generationId is required')
        const activeGenerationId = await rollback(generationId)
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ generationId: activeGenerationId }))
      } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }))
      }
    })().catch((error) => {
      if (!response.headersSent) response.writeHead(500)
      response.end(error instanceof Error ? error.message : String(error))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Supervisor control listener returned an invalid address')
  const path = activePath(root)
  try {
    await mkdir(join(root, '.polyroute'), { recursive: true })
    await writeFile(path, JSON.stringify({ address: '127.0.0.1:' + address.port, token, pid: process.pid }) + '\n', { mode: 0o600, flag: 'wx' })
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw error
  }
  return {
    async close() {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      const state = await readFile(path, 'utf8').catch(() => '')
      if (state.includes(token)) await rm(path, { force: true })
    },
  }
}

export async function rollbackRunningSupervisor(root: string, generationId: string): Promise<string | undefined> {
  const active = await readActiveSupervisor(root)
  if (!active) return undefined
  const response = await fetch('http://' + active.address + '/rollback', {
    method: 'POST',
    headers: { 'x-polyroute-supervisor-token': active.token, 'content-type': 'application/json' },
    body: JSON.stringify({ generationId }),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  })
  const result: unknown = await response.json()
  if (!response.ok) {
    const message = typeof result === 'object' && result !== null && 'error' in result ? String(result.error) : response.statusText
    throw new Error('Active supervisor rollback failed: ' + message)
  }
  if (typeof result !== 'object' || result === null || !('generationId' in result) || typeof result.generationId !== 'string') {
    throw new Error('Active supervisor returned an invalid rollback result')
  }
  return result.generationId
}
