import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { buildGateway, createGoHandlerKey } from '../../src/gateway/generate.js'

it('keeps stale staging untouched and recovers from a real Go compilation failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-go-recover-'))
  try {
    await cp(fileURLToPath(new URL('../../testdata/mapping-app/', import.meta.url)), root, { recursive: true })
    const stale = 'build_00000000000000000000000000000000'
    await mkdir(join(root, 'polyroute_generated/staging', stale), { recursive: true })
    await writeFile(join(root, 'polyroute_generated/staging', stale, 'owner.txt'), 'another build')
    const originalModule = await readFile(join(root, 'go.mod'), 'utf8')
    const sourcePath = 'src/routes/users/[id]/route.go'
    const original = await readFile(join(root, sourcePath), 'utf8')
    const routes = [{ id: 'go.recovery', sourcePath, path: '/users/:id', method: 'GET', handlerExport: 'GET', handlerKey: createGoHandlerKey('go.recovery', 'GET') }]
    const options = { projectRoot: root, outputPath: join(root, process.platform === 'win32' ? 'gateway.exe' : 'gateway'), routes }
    await writeFile(join(root, sourcePath), original + '\nvar invalid int = "cannot compile"\n')
    await expect(buildGateway(options)).rejects.toThrow()
    expect(await readdir(join(root, 'polyroute_generated/staging'))).toEqual([stale])
    expect(await readdir(join(root, 'src/polyroute_generated/staging'))).toEqual([])
    await writeFile(join(root, sourcePath), original)
    const [first, second] = await Promise.all([
      buildGateway(options), buildGateway({ ...options, outputPath: options.outputPath + '.second' }),
    ])
    expect(first.gatewayArtifactId).toBe(second.gatewayArtifactId)
    expect(first.packages[0]!.stagingDirectory).not.toBe(second.packages[0]!.stagingDirectory)
    expect(await readdir(join(root, 'polyroute_generated/staging'))).toEqual([stale])
    expect(await readdir(join(root, 'src/polyroute_generated/staging'))).toEqual([])
    expect(await readFile(join(root, 'polyroute_generated/staging', stale, 'owner.txt'), 'utf8')).toBe('another build')
    expect(await readFile(join(root, 'go.mod'), 'utf8')).toBe(originalModule)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 120000)
