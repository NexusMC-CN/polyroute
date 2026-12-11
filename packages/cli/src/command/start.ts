import { runApplication, type StartedRuntime, type StartOptions } from '../runtime/application.js'
import type { SupervisorStatus } from '../runtime/supervisor.js'

export type { StartedRuntime, StartOptions }

export function startCommand(
  root: string,
  options: StartOptions = {},
  onReady?: (status: SupervisorStatus) => void,
  onDiagnostic?: (message: string) => void,
): Promise<StartedRuntime> {
  return runApplication(root, options, false, onReady, onDiagnostic)
}
