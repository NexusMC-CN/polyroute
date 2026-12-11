import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export interface GoBuildContext {
  mode: 'readonly' | 'vendor'
  flags: string
  workspace: string
  vendorRoot: string
}

/** Keep Go's explicit/automatic vendor selection without allowing module writes. */
export async function resolveGoBuildContext(hostModule: string, goFlags?: string): Promise<GoBuildContext> {
  const { stdout } = await execute('go', ['env', '-json', 'GOFLAGS', 'GOWORK'], {
    cwd: hostModule, windowsHide: true, timeout: 10_000,
    env: { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: goFlags ?? process.env.GOFLAGS },
  })
  const values = JSON.parse(stdout) as { GOFLAGS: string; GOWORK: string }
  const flags = values.GOFLAGS ?? ''
  const tokens = (flags.match(/"[^"]*"|'[^']*'|\S+/g) ?? [])
    .map(token => token.startsWith('"') || token.startsWith("'") ? token.slice(1, -1) : token)
  const explicit = tokens.filter(token => /^--?mod=/.test(token)).at(-1)?.split('=')[1]
  const workspace = values.GOWORK && values.GOWORK !== 'off' ? values.GOWORK : ''
  const vendorRoot = workspace ? dirname(workspace) : hostModule
  let mode: GoBuildContext['mode'] = explicit === 'vendor' ? 'vendor' : 'readonly'
  if (explicit === undefined) {
    const metadata = await readFile(workspace || join(hostModule, 'go.mod'), 'utf8')
    const version = /^go\s+(\d+)\.(\d+)/m.exec(metadata)
    const automatic = version && (Number(version[1]) > 1 || Number(version[1]) === 1 && Number(version[2]) >= (workspace ? 22 : 14))
    const vendor = await stat(join(vendorRoot, 'vendor')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (automatic && vendor?.isDirectory()) mode = 'vendor'
  }
  return { mode, flags, workspace, vendorRoot }
}
