import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runCli } from '../../src/command/run.js'

async function invoke(root: string, ...args: string[]) {
  const stdout: string[] = [], stderr: string[] = []
  const previousExitCode = process.exitCode
  process.exitCode = undefined
  try {
    await runCli(args, { cwd: root, stdout: value => stdout.push(value), stderr: value => stderr.push(value) })
    return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode: process.exitCode ?? 0 }
  } finally {
    process.exitCode = previousExitCode
  }
}

it('installs a pinned dependency in the configured Go module inside its native workspace', { timeout: 30_000 }, async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-get-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'backend'))
  await mkdir(join(root, 'dependency'))
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ goModuleDir: 'backend' }))
  const rootModule = 'module example.com/root\n\ngo 1.26.0\n'
  await writeFile(join(root, 'go.mod'), rootModule)
  const workspace = 'go 1.26.0\n\nuse (\n .\n ./backend\n)\n'
  await writeFile(join(root, 'go.work'), workspace)
  await writeFile(join(root, 'backend/go.mod'), 'module example.com/backend\n\ngo 1.26.0\n\nreplace example.com/dependency => ../dependency\n')
  await writeFile(join(root, 'dependency/go.mod'), 'module example.com/dependency\n\ngo 1.26.0\n')
  await writeFile(join(root, 'dependency/value.go'), 'package dependency\n\nfunc Value() string { return "installed" }\n')

  const result = await invoke(root, 'go', 'get', 'example.com/dependency@v1.2.3')

  expect(result.exitCode, result.stderr).toBe(0)
  expect(await readFile(join(root, 'backend/go.mod'), 'utf8')).toMatch(/require example\.com\/dependency v1\.2\.3/)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(rootModule)
  expect(await readFile(join(root, 'go.work'), 'utf8')).toBe(workspace)
})

it('reports native Go diagnostics and a failed install to the CLI caller', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-get-error-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const contents = 'module example.com/app\n\ngo invalid\n'
  await writeFile(join(root, 'go.mod'), contents)

  const result = await invoke(root, 'go', 'get', 'example.com/dependency@v1.2.3')

  expect(result.exitCode).toBe(1)
  expect(result.stderr).toMatch(/go\.mod/)
  expect(result.stderr).toMatch(/invalid go version/)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(contents)
})

it('rejects unsupported Go install arguments before module writes', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-get-argument-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const contents = 'module example.com/app\n\ngo 1.26.0\n'
  await writeFile(join(root, 'go.mod'), contents)

  for (const argument of ['-u', '--modfile=other.mod', './...', 'go@1.27', 'toolchain@go1.27', 'example.com/dependency@v1.2.3;echo injected']) {
    const result = await invoke(root, 'go', 'get', argument)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toMatch(/Unsupported Go dependency argument/)
    expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(contents)
  }
})

it('requires an explicit supported Go subcommand and at least one dependency', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-get-usage-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  for (const args of [['go'], ['go', 'get'], ['go', 'mod', 'tidy']]) {
    const result = await invoke(root, ...args)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Usage: polyroute go get <module[@version]...>')
  }
})

it('does not install into an ancestor module outside the configured project', async ({ onTestFinished }) => {
  const parent = await mkdtemp(join(tmpdir(), 'polyroute-go-get-ancestor-'))
  onTestFinished(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'application')
  await mkdir(root)
  await mkdir(join(parent, 'dependency'))
  const contents = 'module example.com/ancestor\n\ngo 1.26.0\n\nreplace example.com/dependency => ./dependency\n'
  await writeFile(join(parent, 'go.mod'), contents)
  await writeFile(join(parent, 'dependency/go.mod'), 'module example.com/dependency\n\ngo 1.26.0\n')

  const result = await invoke(root, 'go', 'get', 'example.com/dependency@v1.2.3')

  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain('goModuleDir')
  expect(await readFile(join(parent, 'go.mod'), 'utf8')).toBe(contents)
})
