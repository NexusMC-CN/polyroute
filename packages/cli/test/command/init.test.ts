import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { initCommand } from '../../src/command/init.js'

it('generates a runnable three-language application with local compilers and CLI scripts', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-init-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await initCommand(root)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  expect(manifest.devDependencies['@types/node']).toBe('24.10.15')
  expect(manifest.dependencies['@rescript/runtime']).toBe('12.3.1')
  expect(manifest).toMatchObject({
    type: 'module', engines: { node: '>=24' },
    dependencies: { '@nexusmc/polyroute': '0.2.0-preview.1' },
    devDependencies: { typescript: '7.0.2', rescript: '12.3.1' },
    scripts: { dev: 'polyroute dev', build: 'polyroute build', start: 'polyroute start', rollback: 'polyroute rollback' },
  })
  expect(await readFile(join(root, 'src/routes/hello/route.ts'), 'utf8')).toContain('export function GET')
  expect(await readFile(join(root, 'src/routes/catalog/route_CatalogRoute.res'), 'utf8')).toContain('let get')
  expect(await readFile(join(root, 'src/routes/go-health/route.go'), 'utf8')).toContain('func GET')
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toMatch(/github\.com\/Microsoft\/go-winio v0\.6\.4/)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toMatch(/golang\.org\/x\/sys v0\.49\.0/)
  expect(await readFile(join(root, 'go.sum'), 'utf8')).toContain('github.com/Microsoft/go-winio v0.6.4 h1:')
})

it('preserves an existing application package manifest', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-init-existing-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const contents = '{"name":"existing-app","scripts":{"dev":"custom"}}\n'
  await writeFile(join(root, 'package.json'), contents)
  await initCommand(root)
  expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(contents)
})

it('preserves an existing Go module and does not add unrelated framework checksums', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-init-existing-go-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const contents = 'module example.com/existing\n\ngo 1.26.0\n'
  await writeFile(join(root, 'go.mod'), contents)
  await initCommand(root)
  expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(contents)
  await expect(readFile(join(root, 'go.sum'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(root, 'internal/polyrouteipc/deps_windows.go'))).rejects.toMatchObject({ code: 'ENOENT' })
})
it('keeps new-app Gateway platform dependencies available to native Go vendor', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-init-vendor-')); onTestFinished(() => rm(root, { recursive: true, force: true }))
  await initCommand(root)
  const options = { cwd: root, env: { ...process.env, GOWORK: 'off', GOTOOLCHAIN: 'local' }, windowsHide: true, timeout: 60000 }
  await promisify(execFile)('go', ['mod', 'vendor'], options)
  const result = await promisify(execFile)('go', ['list', '-mod=vendor', 'github.com/Microsoft/go-winio'], options)
  expect(result.stdout.trim()).toBe('github.com/Microsoft/go-winio')
}, 60000)
