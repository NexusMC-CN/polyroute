import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { createGenerationManager, loadGeneration, type StagedGeneration } from '../generation/build.js'
import { projectState, buildApp, buildWorkspace, buildInputFingerprints, checkGoToolchain } from '../build/app.js'
import { publicAddress, readConfig } from '../config/index.js'
import { readCurrentGeneration } from '../generation/pointer.js'
import { createSupervisor, type SupervisorStatus } from './supervisor.js'
import { commitGeneration, getPreviousGeneration, startSupervisorControl } from './control.js'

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
  const startupTrust = JSON.stringify(config.ingress?.trustedProxies ?? [])
  const reportedTrustChanges = new Set<string>()
  const state = projectState(root)
  const manager = createGenerationManager(state)
  const runtime = createSupervisor(root, state.buildRoot, onDiagnostic, config.ingress)
  const transactionSupervisor = {
    ...runtime.supervisor,
    writePointer: (_pointerPath: string, generationId: string) => commitGeneration(root, generationId),
  }
  let active: StagedGeneration | undefined
  let lastReported: SupervisorStatus | undefined
  // Rollback changes the serving generation, not the workspace's last compiler
  // output layout. Continue watching that layout until the next compilation.
  let inputGeneration: StagedGeneration | undefined
  let inputFingerprints: Awaited<ReturnType<typeof buildInputFingerprints>> | undefined
  let toolchain: string | undefined
  let closed = false
  let tail = Promise.resolve()

  function announceActive() {
    const status = runtime.status(active!)
    if (lastReported && (Object.keys(status) as (keyof SupervisorStatus)[])
      .every(key => status[key] === lastReported![key])) return
    onReady(status)
    lastReported = status
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  const control = await startSupervisorControl(root, async (generationId) => {
    if (!active) throw new Error('PolyRoute is starting')
    return enqueue(async () => {
      if (closed) throw new Error('PolyRoute is shutting down')
      if (!runtime.recoveryReady()) throw new Error('Runtime recovery has not converged; retry rollback after recovery')
      const target = generationId || await getPreviousGeneration(root)
      try {
        active = await manager.rollback(target, transactionSupervisor)
        return active.manifest.generationId
      } finally {
        // A failed rollback can restore the same build in a new Gateway child.
        announceActive()
      }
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
      let builtInputs: { node?: string; gateway: string } | undefined
      if (watch || !current) {
        toolchain = await checkGoToolchain(root)
        starting = await buildWorkspace(root, async (scratch) => {
          const { candidate, inputFingerprints: inputs } = await buildApp(root, config, scratch, toolchain!, current)
          builtInputs = inputs
          return manager.stage(candidate)
        })
      } else {
        starting = current
      }
      await runtime.activate(starting, publicAddress(config, options))
      await commitGeneration(root, starting.manifest.generationId)
      active = starting
      inputGeneration = starting
      inputFingerprints = watch ? await buildInputFingerprints(root, config, active, toolchain!) : undefined
      if (inputFingerprints && builtInputs) inputFingerprints = { node: builtInputs.node ?? inputFingerprints.node, gateway: builtInputs.gateway }
      announceActive()
    } catch (error) {
      await Promise.allSettled([control.close(), runtime.close()])
      throw error
    }
  })

  async function tick() {
    const current = active!
    if (await runtime.recoverGateway(current)) announceActive()
    if (!runtime.recoveryReady()) return
    if (!watch) return
    const activeConfig = await readConfig(root)
    const requestedTrust = JSON.stringify(activeConfig.ingress?.trustedProxies ?? [])
    if (requestedTrust !== startupTrust && !reportedTrustChanges.has(requestedTrust)) {
      reportedTrustChanges.add(requestedTrust)
      onDiagnostic('ingress.trustedProxies changed; restart the application to apply the new trust policy')
    }
    const nextFingerprints = await buildInputFingerprints(root, activeConfig, inputGeneration ?? current, toolchain!)
    const nodeChanged = nextFingerprints.node !== inputFingerprints?.node
    const gatewayChanged = nextFingerprints.gateway !== inputFingerprints?.gateway
    if (!nodeChanged && !gatewayChanged) return
    const mode = nodeChanged && gatewayChanged ? 'all' : gatewayChanged ? 'gateway' : 'node'
    let builtInputs: { node?: string; gateway: string } | undefined
    try {
      await buildWorkspace(root, async (scratch) => {
        const { candidate, reusedGateway, inputFingerprints: inputs } = await buildApp(root, activeConfig, scratch, toolchain!, current, mode, runtime.discover)
        builtInputs = inputs
        // Record the commit before workspace cleanup, which can itself fail.
        active = reusedGateway
          ? await manager.publishNodeCandidate(candidate, transactionSupervisor)
          : await manager.publishGatewayCandidate(candidate, transactionSupervisor)
        if (mode !== 'gateway') inputGeneration = active
      })
      const refreshed = await buildInputFingerprints(root, activeConfig, inputGeneration ?? active!, toolchain!)
      // Acknowledge the frozen candidate, not edits arriving during publication
      // or old-process drain. Go-only publication never compiled new Node input.
      inputFingerprints = { node: mode === 'gateway' ? nextFingerprints.node : builtInputs?.node ?? refreshed.node, gateway: builtInputs?.gateway ?? nextFingerprints.gateway }
    } catch (error) {
      // A post-commit fingerprint or scratch-cleanup failure is diagnostic only;
      // the new runtime is already serving and must not be published a second time.
      if (active !== current) throw error
      if (nodeChanged && gatewayChanged) {
        try {
          await buildWorkspace(root, async (scratch) => {
            const { candidate, reusedGateway, inputFingerprints: inputs } = await buildApp(root, activeConfig, scratch, toolchain!, current, 'gateway')
            builtInputs = inputs
            if (reusedGateway) throw new Error('Go inputs changed without changing the Gateway identity')
            active = await manager.publishGatewayCandidate(candidate, transactionSupervisor)
          })
          inputFingerprints = {
            node: nextFingerprints.node,
            gateway: builtInputs?.gateway ?? nextFingerprints.gateway,
          }
        } catch (fallbackError) {
          const detail = active !== current ? 'Go-only generation committed; input refresh failed: ' : 'Go-only update failed: '
          throw new AggregateError([error, fallbackError], diagnostic(error) + '\n' + detail + diagnostic(fallbackError))
        }
      } else if (nodeChanged && !gatewayChanged) {
        inputFingerprints = { node: nextFingerprints.node, gateway: nextFingerprints.gateway }
      }
      throw error
    } finally {
      // Include successful Go-only recovery even though the Node error is still
      // reported by the caller. stdout and status() must describe the same build.
      announceActive()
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
      runtime.cancelRecovery()
      try {
        await tail
        await control.close()
      } finally {
        await runtime.close()
      }
    },
  }
}
