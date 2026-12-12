import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
    dependencies: { '@nexusmc/polyroute': '0.1.0-preview.0' },
    devDependencies: { typescript: '7.0.2', rescript: '12.3.1' },
    scripts: { dev: 'polyroute dev', build: 'polyroute build', start: 'polyroute start', rollback: 'polyroute rollback' },
  })
  expect(await readFile(join(root, 'src/routes/hello/route.ts'), 'utf8')).toContain('export function GET')
  expect(await readFile(join(root, 'src/routes/catalog/route_CatalogRoute.res'), 'utf8')).toContain('let get')
  expect(await readFile(join(root, 'src/routes/go-health/route.go'), 'utf8')).toContain('func GET')
})

it('preserves an existing application package manifest', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-init-existing-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const contents = '{"name":"existing-app","scripts":{"dev":"custom"}}\n'
  await writeFile(join(root, 'package.json'), contents)
  await initCommand(root)
  expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(contents)
})
