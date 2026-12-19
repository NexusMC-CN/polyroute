import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'

export async function crashChild(child: ChildProcess): Promise<void> {
  // A graceful shutdown can leave the Node Runtime's IPC channel open.
  child.kill('SIGKILL')
  await once(child, 'exit', { signal: AbortSignal.timeout(5000) })
}
