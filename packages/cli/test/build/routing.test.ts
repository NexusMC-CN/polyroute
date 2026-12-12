import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readConfig } from '../../src/config/index.js'
import { scanConfiguredRoutes } from '../../src/build/routing.js'
import { runCli } from '../../src/command/run.js'
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
it('applies a single prefix and excludes helper routes using project-relative directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-routing-scan-')); roots.push(root)
  for (const folder of ['', '/users/_id', '/private', '/readyz']) {
    await mkdir(join(root, 'api' + folder), { recursive: true })
    await writeFile(join(root, 'api' + folder, 'route.ts'), 'export const GET = () => "ok"')
  }
  await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({ routing: { filesystem: { directory: 'api', prefix: '/v1', exclude: ['api/private'], routeParams: true } } }))
  expect((await scanConfiguredRoutes(root, await readConfig(root))).map(route => route.path).sort()).toEqual(['/v1', '/v1/readyz', '/v1/users/:id'])
})
it('explains that route inspection requires a frozen built generation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-routing-empty-')); roots.push(root)
  const errors: string[] = []
  const exitCode = process.exitCode
  try {
    await runCli(['routes'], { cwd: root, stderr: value => errors.push(value) })
    expect(errors.join('')).toMatch(/polyroute build/)
    expect(process.exitCode).toBe(1)
  } finally { process.exitCode = exitCode }
})
