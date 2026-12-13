import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export interface GoBuildContext {
  mode: 'readonly' | 'vendor'
  flags: string
  workspace: string
  vendorRoot: string
  fingerprint?: string
  nativeResourceDigest?: string
  cgoCppflags?: string
  cgoEnabled?: boolean
}

/** Go may write go.work.sum even with -mod=readonly. Isolate only that file
 * and rewrite workspace-relative paths in a private copy using Go's parser. */
export async function executeReadOnlyGo(args: string[], hostModule: string, context: GoBuildContext, options: { timeout?: number; maxBuffer?: number } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: context.flags }
  // Go does not track arbitrary native includes (for example nested .inc files)
  // in its package cache. Its cgo action does track CPPFLAGS, so add a harmless,
  // private macro only to build subprocesses. Never mutate user flags or files.
  if (args[0] === 'build' && context.nativeResourceDigest) {
    if (!/^[a-f0-9]{64}$/.test(context.nativeResourceDigest)) throw new Error('Invalid Go native resource digest')
    env.CGO_CPPFLAGS = [context.cgoCppflags ?? process.env.CGO_CPPFLAGS ?? '', '-DPOLYROUTE_NATIVE_RESOURCE_' + context.nativeResourceDigest + '=1'].filter(Boolean).join(' ')
  }
  if (!context.workspace || context.mode === 'vendor') return execute('go', args, { cwd: hostModule, env, windowsHide: true, ...options })
  const parsed = await execute('go', ['work', 'edit', '-json', context.workspace], { cwd: hostModule, env, windowsHide: true, timeout: 10000 })
  const work = JSON.parse(parsed.stdout) as { Use?: Array<{ DiskPath: string }>; Replace?: Array<{ Old: { Path: string; Version?: string }; New: { Path: string; Version?: string } }> }
  const directory = await mkdtemp(join(tmpdir(), 'polyroute-gowork-'))
  try {
    const path = join(directory, 'go.work')
    await writeFile(path, await readFile(context.workspace))
    try { await writeFile(path + '.sum', await readFile(context.workspace + '.sum')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const edits: string[] = []
    for (const entry of work.Use ?? []) if (!isAbsolute(entry.DiskPath)) {
      edits.push('-dropuse=' + entry.DiskPath, '-use=' + resolve(dirname(context.workspace), entry.DiskPath))
    }
    for (const entry of work.Replace ?? []) if (!entry.New.Version && !isAbsolute(entry.New.Path)) {
      edits.push('-replace=' + entry.Old.Path + (entry.Old.Version ? '@' + entry.Old.Version : '') + '=' + resolve(dirname(context.workspace), entry.New.Path))
    }
    const isolated = { ...env, GOWORK: path }
    if (edits.length) await execute('go', ['work', 'edit', ...edits], { cwd: hostModule, env: isolated, windowsHide: true, timeout: 10000 })
    return await execute('go', args, { cwd: hostModule, env: isolated, windowsHide: true, ...options })
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5 }) }
}

export const ipcWindowsDependencies = [
  { package: 'github.com/Microsoft/go-winio', version: 'v0.6.4' },
  { package: 'golang.org/x/sys/windows', module: 'golang.org/x/sys', version: 'v0.49.0' },
] as const

/** Inspect the application's resolved dependency graph without installing or editing it. */
export async function inspectIpcBuildDependencies(hostModule: string, context: GoBuildContext): Promise<readonly { package: string; function: string }[]> {
  const env = { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: context.flags }
  const required = 'github.com/Microsoft/go-winio@v0.6.4 golang.org/x/sys@v0.49.0'
  const guidance = 'Run in ' + JSON.stringify(hostModule) + ': go get ' + required
    + (context.workspace ? '; update the selected workspace module, then run go work sync if required' : '')
    + (context.mode === 'vendor' ? '; retain Windows transport imports in an application package (for example ipcdeps/deps_windows.go with blank imports of github.com/Microsoft/go-winio and golang.org/x/sys/windows), then run ' + (context.workspace ? 'go work vendor' : 'go mod vendor') : '')
    + '. PolyRoute does not install dependencies or change go.mod, go.sum, go.work or go.work.sum during builds.'
  let target: { GOOS: string; GOVERSION: string }
  try {
    const result = await execute('go', ['env', '-json', 'GOOS', 'GOVERSION'], { cwd: hostModule, env, windowsHide: true, timeout: 10000 })
    target = JSON.parse(result.stdout) as typeof target
  } catch (error) {
    throw new Error('Cannot inspect Go IPC toolchain for ' + JSON.stringify(hostModule) + '. Go 1.26.0 or newer is required for Windows IPC. ' + guidance, { cause: error })
  }
  if (target.GOOS !== 'windows') return []
  const atLeast126 = (version: string) => {
    const match = /^(?:go)?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version)
    return !!match && (Number(match[1]) > 1 || Number(match[1]) === 1 && Number(match[2]) >= 26)
  }
  const metadata = await readFile(join(hostModule, 'go.mod'), 'utf8')
  const directive = /^go\s+(\S+)/m.exec(metadata)?.[1] ?? ''
  const workspaceDirective = context.workspace ? /^go\s+(\S+)/m.exec(await readFile(context.workspace, 'utf8'))?.[1] ?? '' : undefined
  if (!atLeast126(target.GOVERSION) || !atLeast126(directive) || workspaceDirective !== undefined && !atLeast126(workspaceDirective)) {
    throw new Error('Windows IPC in ' + JSON.stringify(hostModule) + ' requires Go toolchain and effective go.mod/go.work go directives >= 1.26.0; found toolchain ' + target.GOVERSION + ', module ' + directive + (workspaceDirective === undefined ? '' : ', workspace ' + workspaceDirective) + '. Upgrade explicitly before building. ' + guidance)
  }
  try {
    const listed = await executeReadOnlyGo(['list', '-mod=' + context.mode, '-f', '{{if .Module}}{{.Module.Path}} {{.Module.Version}}{{if .Module.Replace}} replaced{{end}}{{end}}', ...ipcWindowsDependencies.map(entry => entry.package)], hostModule, context, { timeout: 100000 })
    const lines = listed.stdout.trim().split(/\r?\n/)
    for (const entry of ipcWindowsDependencies) {
      const module = 'module' in entry ? entry.module : entry.package
      if (!lines.includes(module + ' ' + entry.version)) throw new Error('Expected resolved dependency ' + module + '@' + entry.version)
    }
  } catch (error) {
    throw new Error('Windows IPC dependency preflight failed in ' + JSON.stringify(hostModule) + ' (' + context.mode + ' mode); requires ' + required + '. ' + guidance + ' Diagnostic: ' + (error instanceof Error ? error.message : String(error)), { cause: error })
  }
  return ipcWindowsDependencies.map(entry => ({ package: entry.package, function: '' }))
}

/** Keep Go's explicit/automatic vendor selection without allowing module writes. */
export async function resolveGoBuildContext(hostModule: string, goFlags?: string): Promise<GoBuildContext> {
  const { stdout } = await execute('go', ['env', '-json', 'GOFLAGS', 'GOWORK', 'GOVERSION', 'GOOS', 'GOARCH', 'GOAMD64', 'GOARM', 'GOARM64', 'GOEXPERIMENT', 'CGO_ENABLED', 'CC', 'CXX', 'CGO_CFLAGS', 'CGO_CPPFLAGS', 'CGO_CXXFLAGS', 'CGO_FFLAGS', 'CGO_LDFLAGS', 'PKG_CONFIG'], {
    cwd: hostModule, windowsHide: true, timeout: 10_000,
    env: { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: goFlags ?? process.env.GOFLAGS },
  })
  const values = JSON.parse(stdout) as Record<string, string>
  let compilerVersion = ''
  if (values.CGO_ENABLED === '1') {
    const compiler = (values.CC?.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(part => /^["']/.test(part) ? part.slice(1, -1) : part)
    try {
      if (!compiler[0]) throw new Error('No CC configured')
      const checked = await execute(compiler[0], [...compiler.slice(1), '--version'], { cwd: hostModule, windowsHide: true, timeout: 10000 })
      compilerVersion = checked.stdout + checked.stderr
    } catch (error) {
      throw new Error('cgo C compiler preflight failed for ' + JSON.stringify(values.CC) + '; install a native Go-compatible C compiler or set CGO_ENABLED=0', { cause: error })
    }
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({ ...values, compilerVersion })).digest('hex')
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
  return { mode, flags, workspace, vendorRoot, fingerprint, cgoCppflags: values.CGO_CPPFLAGS, cgoEnabled: values.CGO_ENABLED === '1' }
}
