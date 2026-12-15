import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runApplication } from '../../src/runtime/application.js'
import { buildApp, buildInputFingerprints } from '../../src/build/app.js'
import type { GenerationCandidate, StagedGeneration } from '../../src/generation/build.js'

const state = vi.hoisted(() => ({
  stage: vi.fn(), publishNodeCandidate: vi.fn(), publishGatewayCandidate: vi.fn(), rollback: vi.fn(),
  gatewayPid: 10, cleanupError: '', recoveryReady: true,
  ingress: { trustedProxies: [] as string[] },
  rollbackControl: undefined as undefined | ((id: string) => Promise<string>),
}))
vi.mock('../../src/generation/build.js', () => ({
  createGenerationManager: () => state, loadGeneration: vi.fn(),
}))
vi.mock('../../src/build/app.js', () => ({
  projectState: (root: string) => ({ buildRoot: join(root, '.polyroute/builds'), pointerPath: join(root, '.polyroute/current.json') }),
  buildApp: vi.fn(), buildInputFingerprints: vi.fn(), checkGoToolchain: async () => 'test-go',
  buildWorkspace: async (_root: string, build: (scratch: string) => Promise<unknown>) => {
    const result = await build('scratch')
    if (state.cleanupError) {
      const error = new Error(state.cleanupError)
      state.cleanupError = ''
      throw error
    }
    return result
  },
}))
vi.mock('../../src/config/index.js', () => ({ readConfig: async () => ({ ingress: { trustedProxies: [...state.ingress.trustedProxies] } }), publicAddress: () => '127.0.0.1:0' }))
vi.mock('../../src/generation/pointer.js', () => ({ readCurrentGeneration: async () => undefined }))
vi.mock('../../src/runtime/control.js', () => ({
  commitGeneration: vi.fn(), getPreviousGeneration: async () => 'gen-a',
  startSupervisorControl: async (_root: string, rollback: (id: string) => Promise<string>) => {
    state.rollbackControl = rollback
    return { close: async () => {} }
  },
}))
vi.mock('../../src/runtime/supervisor.js', () => ({
  createSupervisor: () => ({
    supervisor: {}, activate: async () => {}, close: async () => {}, recoverGateway: async () => false,
    recoveryReady: () => state.recoveryReady, cancelRecovery: () => {},
    status: (generation: StagedGeneration) => ({
      ...generation.manifest, publicAddress: '127.0.0.1:3000', gatewayPid: state.gatewayPid, nodePid: 20,
    }),
  }),
}))

const roots: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.resetAllMocks()
  state.rollbackControl = undefined
  state.gatewayPid = 10
  state.cleanupError = ''
  state.recoveryReady = true
  state.ingress = { trustedProxies: [] }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function generation(id: string): StagedGeneration {
  return {
    directory: id, manifestPath: id + '/manifest.json',
    manifest: { manifestVersion: 1, generationId: id, gatewayArtifactId: 'gateway-' + id, goRegistryId: 'registry-' + id, nodeArtifactId: 'node-a', routes: [] },
  }
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-watch-'))
  roots.push(root)
  vi.useFakeTimers()
  const current = generation('gen-a')
  const next = generation('gen-b')
  vi.mocked(buildApp).mockResolvedValue({ candidate: { manifest: current.manifest, files: [] }, reusedGateway: false })
  state.stage.mockResolvedValue(current)
  state.publishGatewayCandidate.mockResolvedValue(next)
  state.rollback.mockResolvedValue(current)
  vi.mocked(buildInputFingerprints).mockResolvedValue({ node: 'node-new', gateway: 'go-new' })
  vi.mocked(buildInputFingerprints).mockResolvedValueOnce({ node: 'node-old', gateway: 'go-old' })
  const onReady = vi.fn()
  const onDiagnostic = vi.fn()
  const runtime = await runApplication(root, {}, true, onReady, onDiagnostic)
  const candidate: GenerationCandidate = { manifest: next.manifest, files: [] }
  vi.mocked(buildApp).mockResolvedValue({ candidate, reusedGateway: false })
  return { runtime, current, next, onReady, onDiagnostic }
}

it('warns once for a changed startup trust policy without publishing or changing the active runtime', async () => {
  const { runtime, onDiagnostic } = await setup()
  try {
    vi.mocked(buildInputFingerprints).mockResolvedValue({ node: 'node-old', gateway: 'go-old' })
    const status = runtime.status()
    state.ingress = { trustedProxies: ['127.0.0.1/32'] }
    await vi.advanceTimersByTimeAsync(1200)
    expect(runtime.status()).toEqual(status)
    expect(state.publishNodeCandidate).not.toHaveBeenCalled()
    expect(state.publishGatewayCandidate).not.toHaveBeenCalled()
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    expect(onDiagnostic.mock.calls[0]![0]).toMatch(/trustedProxies.*restart/i)
    state.ingress = { trustedProxies: [] }
    await vi.advanceTimersByTimeAsync(400)
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
  } finally { await runtime.close() }
})

it('announces a successful Go fallback and still reports the failed combined update', async () => {
  const { runtime, onReady, onDiagnostic } = await setup()
  try {
    vi.mocked(buildApp).mockRejectedValueOnce(new Error('TypeScript build failed'))
    await vi.advanceTimersByTimeAsync(400)
    expect(state.publishGatewayCandidate).toHaveBeenCalledTimes(1)
    expect(runtime.status().generationId).toBe('gen-b')
    expect(onReady.mock.calls.map(([status]) => status.generationId)).toEqual(['gen-a', 'gen-b'])
    expect(onDiagnostic).toHaveBeenCalledWith('TypeScript build failed')
    await vi.advanceTimersByTimeAsync(400)
    expect(state.publishGatewayCandidate).toHaveBeenCalledTimes(1)
  } finally { await runtime.close() }
})

it('announces an already committed generation when refreshing fingerprints fails without publishing again', async () => {
  const { runtime, onReady, onDiagnostic } = await setup()
  try {
    vi.mocked(buildInputFingerprints)
      .mockResolvedValueOnce({ node: 'node-new', gateway: 'go-new' })
      .mockRejectedValueOnce(new Error('input refresh failed'))
    await vi.advanceTimersByTimeAsync(400)
    expect(runtime.status().generationId).toBe('gen-b')
    expect(onReady.mock.calls.map(([status]) => status.generationId)).toEqual(['gen-a', 'gen-b'])
    expect(state.publishGatewayCandidate).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenCalledWith('input refresh failed')
  } finally { await runtime.close() }
})

it('announces successful control rollbacks using the same active generation as status()', async () => {
  const { runtime, next, onReady } = await setup()
  try {
    await vi.advanceTimersByTimeAsync(400)
    expect(await state.rollbackControl!('gen-a')).toBe('gen-a')
    expect(runtime.status().generationId).toBe('gen-a')
    expect(onReady.mock.calls.map(([status]) => status.generationId)).toEqual(['gen-a', 'gen-b', 'gen-a'])
    await vi.advanceTimersByTimeAsync(400)
    expect(vi.mocked(buildInputFingerprints).mock.calls.at(-1)![2]).toBe(next)
  } finally { await runtime.close() }
})

it('announces a commit even when scratch cleanup fails and does not attempt a fallback', async () => {
  const { runtime, onReady, onDiagnostic } = await setup()
  try {
    state.cleanupError = 'scratch cleanup failed'
    await vi.advanceTimersByTimeAsync(400)
    expect(runtime.status().generationId).toBe('gen-b')
    expect(onReady.mock.calls.map(([status]) => status.generationId)).toEqual(['gen-a', 'gen-b'])
    expect(state.publishGatewayCandidate).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenCalledWith('scratch cleanup failed')
  } finally { await runtime.close() }
})

it('reports the restored Gateway PID after a failed publication of the same active generation', async () => {
  const { runtime, onReady, onDiagnostic } = await setup()
  try {
    vi.mocked(buildInputFingerprints).mockResolvedValueOnce({ node: 'node-old', gateway: 'go-new' })
    state.publishGatewayCandidate.mockImplementationOnce(async () => {
      state.gatewayPid = 11
      throw new Error('candidate start failed; old Gateway restored')
    })
    await vi.advanceTimersByTimeAsync(400)
    expect(runtime.status()).toMatchObject({ generationId: 'gen-a', gatewayPid: 11 })
    expect(onReady.mock.calls.map(([status]) => [status.generationId, status.gatewayPid]))
      .toEqual([['gen-a', 10], ['gen-a', 11]])
    expect(onDiagnostic).toHaveBeenCalledWith('candidate start failed; old Gateway restored')
  } finally { await runtime.close() }
})

it('reports the restored Gateway PID even when a control rollback rejects', async () => {
  const { runtime, onReady } = await setup()
  try {
    state.rollback.mockImplementationOnce(async () => {
      state.gatewayPid = 12
      throw new Error('rollback target failed')
    })
    await expect(state.rollbackControl!('gen-b')).rejects.toThrow('rollback target failed')
    expect(onReady).toHaveBeenLastCalledWith(expect.objectContaining({ generationId: 'gen-a', gatewayPid: 12 }))
    expect(runtime.status()).toMatchObject({ generationId: 'gen-a', gatewayPid: 12 })
  } finally { await runtime.close() }
})

it('does not absorb a Go edit arriving while a published generation refreshes its input list', async () => {
  const { runtime } = await setup()
  try {
    vi.mocked(buildInputFingerprints)
      .mockResolvedValueOnce({ node: 'node-new', gateway: 'go-new' })
      .mockResolvedValue({ node: 'node-new', gateway: 'go-arrived-during-publication' })
    await vi.advanceTimersByTimeAsync(400)
    expect(state.publishGatewayCandidate).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(state.publishGatewayCandidate).toHaveBeenCalledTimes(2)
  } finally { await runtime.close() }
})

it('keeps source edits pending until runtime recovery converges', async () => {
  const { runtime } = await setup()
  try {
    state.recoveryReady = false
    await vi.advanceTimersByTimeAsync(1200)
    expect(runtime.status().generationId).toBe('gen-a')
    state.recoveryReady = true
    await vi.advanceTimersByTimeAsync(400)
    expect(runtime.status().generationId).toBe('gen-b')
  } finally { await runtime.close() }
})

it('rejects rollback before creating a new switch while recovery is pending', async () => {
  const { runtime } = await setup()
  try {
    state.recoveryReady = false
    await expect(state.rollbackControl!('gen-b')).rejects.toThrow('Runtime recovery has not converged')
    expect(runtime.status().generationId).toBe('gen-a')
  } finally { await runtime.close() }
})
