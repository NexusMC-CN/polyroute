export type RecoveryComponent = 'node' | 'gateway' | 'ingress'

interface ComponentState {
  failures: number
  failedSince?: number
  attempts: number
  retryAt?: number
  pending: boolean
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const

export function recoveryBackoffMs(attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error('Recovery attempt must be a positive integer')
  return BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1]!
}

export class RecoveryCoordinator {
  private readonly states = new Map<RecoveryComponent, ComponentState>()

  private state(component: RecoveryComponent): ComponentState {
    let state = this.states.get(component)
    if (!state) {
      state = { failures: 0, attempts: 0, pending: false }
      this.states.set(component, state)
    }
    return state
  }

  /** Returns true when a failed process should be replaced. */
  observe(component: RecoveryComponent, healthy: boolean, alive: boolean, now = Date.now()): boolean {
    const state = this.state(component)
    if (healthy) {
      state.failures = 0
      state.failedSince = undefined
      state.attempts = 0
      state.retryAt = undefined
      return false
    }
    if (!alive) return true
    if (state.failures === 0) state.failedSince = now
    state.failures += 1
    return state.failures >= 3 && now - state.failedSince! >= 5000
  }

  canAttempt(component: RecoveryComponent, now = Date.now()): boolean {
    const retryAt = this.state(component).retryAt
    return retryAt === undefined || now >= retryAt
  }

  attemptCount(component: RecoveryComponent): number {
    return this.state(component).attempts
  }

  failed(component: RecoveryComponent, now = Date.now()): number {
    const state = this.state(component)
    state.attempts += 1
    state.retryAt = now + recoveryBackoffMs(state.attempts)
    return state.retryAt
  }

  setPending(component: RecoveryComponent, pending: boolean): void {
    this.state(component).pending = pending
  }

  isPending(): boolean {
    return [...this.states.values()].some(state => state.pending)
  }

  blocksPublication(): boolean {
    return this.isPending() || [...this.states.values()].some(state => state.failures > 0 || state.retryAt !== undefined)
  }

  succeeded(component: RecoveryComponent): void {
    this.states.set(component, { failures: 0, attempts: 0, pending: false })
  }
}
