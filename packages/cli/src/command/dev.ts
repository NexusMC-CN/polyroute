import { runApplication, type StartedRuntime, type StartOptions } from '../runtime/application.js'
import type { SupervisorStatus } from '../runtime/supervisor.js'

export function devCommand(
  root: string,
  options: StartOptions = {},
  onReady?: (status: SupervisorStatus) => void,
  onDiagnostic?: (message: string) => void,
): Promise<StartedRuntime> {
  return runApplication(root, options, true, onReady, onDiagnostic)
}
