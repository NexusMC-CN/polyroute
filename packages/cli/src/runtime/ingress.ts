import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { parseGatewayStartup } from '@nexusmc-cn/polyroute-shared'
import type { GatewayIdentity } from '../generation/build.js'

export interface IngressTarget extends GatewayIdentity { endpoint: string; token: string }
export interface IngressProcess {
  process: ChildProcess
  publicAddress: string
  controlAddress: string
  controlToken: string
  artifactId: string
}

function assertTarget(actual: GatewayIdentity, expected: GatewayIdentity) {
  for (const key of ['generationId', 'gatewayArtifactId', 'nodeArtifactId', 'goRegistryId'] as const) {
    if (actual[key] !== expected[key]) throw new Error('Ingress identity mismatch for ' + key)
  }
}

export async function launchIngress(executable: string, artifactId: string, address: string, target: IngressTarget, token: string, onDiagnostic: (message: string) => void, signal?: AbortSignal, trustedProxies: readonly string[] = []): Promise<IngressProcess> {
  const child = spawn(executable, ['--public-addr', address], {
    env: { ...process.env, POLYROUTE_INGRESS_CONTROL_TOKEN: token, POLYROUTE_INGRESS_TARGET: JSON.stringify(target), POLYROUTE_TRUSTED_PROXIES: JSON.stringify(trustedProxies) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  child.stderr!.on('data', data => onDiagnostic(data.toString().trimEnd()))
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout! })
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortListener: (() => void) | undefined
  try {
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(signal?.reason ?? new Error('Ingress startup cancelled'))
      if (signal?.aborted) abortListener()
      else signal?.addEventListener('abort', abortListener, { once: true })
    })
    const [line] = await Promise.race([once(lines, 'line'), exited.then(() => { throw new Error('Ingress exited before readiness') }), aborted, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Ingress startup timed out')), 20000) })]) as [string]
    const ready = parseGatewayStartup(JSON.parse(line), '')
    assertTarget(ready, target)
    return { process: child, publicAddress: ready.publicAddress, controlAddress: ready.controlAddress, controlToken: token, artifactId }
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      let killTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([exited.catch(() => undefined), new Promise<void>(resolve => { killTimer = setTimeout(resolve, 2000) })])
        clearTimeout(killTimer)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await Promise.race([exited.catch(() => undefined), new Promise<void>(resolve => { killTimer = setTimeout(resolve, 1000) })])
      } finally { clearTimeout(killTimer) }
    }
    throw error
  } finally { clearTimeout(timer);if(abortListener)signal?.removeEventListener('abort',abortListener);lines.close() }
}

export async function switchIngress(ingress: IngressProcess, target: IngressTarget, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000)
  const response = await fetch('http://' + ingress.controlAddress + '/__polyroute/control/reload', {
    method: 'POST', headers: { 'x-polyroute-control-token': ingress.controlToken, 'content-type': 'application/json' },
    body: JSON.stringify(target), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error',
  })
  if (!response.ok) { await response.text(); throw new Error('Ingress target switch failed with HTTP ' + response.status) }
  const ready = parseGatewayStartup(await response.json(), '')
  assertTarget(ready, target)
  if (ready.publicAddress !== ingress.publicAddress) throw new Error('Ingress public listener changed during target switch')
}
