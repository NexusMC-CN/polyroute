import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { createGenerationManager, loadGeneration, type StagedGeneration } from './build-generation.js'
import { projectState, buildApp, buildWorkspace, buildInputFingerprints, checkGoToolchain } from './build-app.js'
import { publicAddress, readConfig } from './config.js'
import { readCurrentGeneration } from './current-generation.js'
import { createSupervisor, type SupervisorStatus } from './supervisor.js'
import { commitGeneration, getPreviousGeneration, startSupervisorControl } from './supervisor-control.js'

export interface StartOptions { host?: string; port?: number }
export interface StartedRuntime {
  status(): SupervisorStatus
  close(): Promise<void>
}

function diagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const details = message.split('\n')
    .filter((line) => !line.startsWith('TSFILE:') && !line.includes('node_modules/'))
  return details.slice(0, 5).join('\n') || message.slice(0, 2000)
}

export async function runApplication(
  projectRoot: string,
  options: StartOptions,
  watch: boolean,
  onReady: (status: SupervisorStatus) => void = (status) => process.stdout.write(JSON.stringify(status) + '\n'),
  onDiagnostic: (message: string) => void = (message) => process.stderr.write(message + '\n'),
): Promise<StartedRuntime> {
  const root = await realpath(projectRoot)
  const config = await readConfig(root)
  const state = projectState(root)
  const manager = createGenerationManager(state)
  const runtime = createSupervisor(root, state.buildRoot, onDiagnostic)
  const transactionSupervisor = {
    ...runtime.supervisor,
    writePointer: (_pointerPath: string, generationId: string) => commitGeneration(root, generationId),
  }
  let active: StagedGeneration | undefined
  let inputFingerprints: Awaited<ReturnType<typeof buildInputFingerprints>> | undefined
  let toolchain: string | undefined
  let closed = false
  let tail = Promise.resolve()

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  const control = await startSupervisorControl(root, async (generationId) => {
    if (!active) throw new Error('PolyRoute is starting')
    return enqueue(async () => {
    if (closed) throw new Error('PolyRoute is shutting down')
    const target = generationId || await getPreviousGeneration(root)
    const previous = active!.manifest.generationId
    active = await manager.rollback(target, transactionSupervisor)
    if (previous !== active.manifest.generationId) {
      onReady(runtime.status(active))
    }
    return active.manifest.generationId
    })
  })

  await enqueue(async () => {
    try {
      const id = await readCurrentGeneration(state.pointerPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      const current = id ? await loadGeneration(state.buildRoot, id) : undefined
      let starting: StagedGeneration
      if (watch || !current) {
        toolchain = await checkGoToolchain(root)
        starting = await buildWorkspace(root, async (scratch) => {
          const { candidate } = await buildApp(root, config, scratch, toolchain!, current)
          return manager.stage(candidate)
        })
      } else {
        starting = current
      }
      await runtime.activate(starting, publicAddress(config, options))
      await commitGeneration(root, starting.manifest.generationId)
      active = starting
      inputFingerprints = watch ? await buildInputFingerprints(root, config, active, toolchain!) : undefined
      onReady(runtime.status(active))
    } catch (error) {
      await Promise.allSettled([control.close(), runtime.close()])
      throw error
    }
  })

  async function tick() {
    const current = active!
    if (await runtime.recoverGateway(current)) onReady(runtime.status(current))
    if (!watch) return
    const previous = current.manifest.generationId
    const activeConfig = await readConfig(root)
    const nextFingerprints = await buildInputFingerprints(root, activeConfig, current, toolchain!)
    const nodeChanged = nextFingerprints.node !== inputFingerprints?.node
    const gatewayChanged = nextFingerprints.gateway !== inputFingerprints?.gateway
    if (!nodeChanged && !gatewayChanged) return
    const mode = nodeChanged && gatewayChanged ? 'all' : gatewayChanged ? 'gateway' : 'node'
    try {
      active = await buildWorkspace(root, async (scratch) => {
        const { candidate, reusedGateway } = await buildApp(root, activeConfig, scratch, toolchain!, current, mode)
        if (reusedGateway) return manager.publishNodeCandidate(candidate, transactionSupervisor)
        return manager.publishGatewayCandidate(candidate, transactionSupervisor)
      })
      inputFingerprints = await buildInputFingerprints(root, activeConfig, active, toolchain!)
    } catch (error) {
      if (nodeChanged && gatewayChanged) {
        active = await buildWorkspace(root, async (scratch) => {
          const { candidate, reusedGateway } = await buildApp(root, activeConfig, scratch, toolchain!, current, 'gateway')
          if (reusedGateway) throw new Error('Go inputs changed without changing the Gateway identity')
          return manager.publishGatewayCandidate(candidate, transactionSupervisor)
        })
        inputFingerprints = {
          node: nextFingerprints.node,
          gateway: (await buildInputFingerprints(root, activeConfig, active, toolchain!)).gateway,
        }
      } else if (nodeChanged && !gatewayChanged) {
        inputFingerprints = { node: nextFingerprints.node, gateway: nextFingerprints.gateway }
      }
      throw error
    }
    if (previous !== active.manifest.generationId) {
      onReady(runtime.status(active))
    }
  }

  let ticking = false
  const interval = setInterval(() => {
    if (closed || ticking) return
    ticking = true
    void enqueue(tick).catch((error) => {
      onDiagnostic(diagnostic(error))
    }).finally(() => { ticking = false })
  }, 400)
  return {
    status: () => runtime.status(active!),
    async close() {
      closed = true
      clearInterval(interval)
      try {
        await tail
        await control.close()
      } finally {
        await runtime.close()
      }
    },
  }
}
