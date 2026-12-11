import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import * as adapter from '../../src/index.js'

const require = createRequire(import.meta.url)
const route = 'src/routes/route.mts'
let projectRoot: string

async function put(path: string, contents: string) {
  const destination = join(projectRoot, path)
  await mkdir(dirname(destination), { recursive: true })
  await writeFile(destination, contents)
}

async function setup(emitOptions: object = {}, source = 'export const GET = () => answer + Label.Value') {
  projectRoot = await mkdtemp(join(tmpdir(), 'polyroute-typescript-build-'))
  await mkdir(join(projectRoot, 'node_modules'))
  await symlink(
    dirname(require.resolve('typescript/package.json')),
    join(projectRoot, 'node_modules/typescript'),
    'junction',
  )
  await put('package.json', '{"type":"module"}')
  await put('base.json', JSON.stringify({
    compilerOptions: { rootDir: './src', outDir: './output', module: 'NodeNext', strict: true, ...emitOptions },
  }))
  await put('configs/tsconfig.json', JSON.stringify({ extends: '../base.json', include: ['../src'] }))
  await put('src/shared.ts', 'export const answer = 7')
  await put(route, 'import { answer } from "../shared.js"\nconst enum Label { Value = " TS" }\n' + source)
  expect(adapter).toHaveProperty('buildTypeScript', expect.any(Function))
  return { projectRoot, tsconfig: 'configs/tsconfig.json', sourceFiles: [route] }
}

afterEach(async () => {
  if (projectRoot) await rm(projectRoot, { recursive: true, force: true })
})

it('loads the actual emitted module and dependency under the inherited outDir', async () => {
  const options = await setup()
  const result = await adapter.buildTypeScript(options)
  expect(result.entries.get(route)).toBe('output/routes/route.mjs')
  expect(result.files).toEqual(expect.arrayContaining(['output/routes/route.mjs', 'output/shared.js']))
  expect(result.inputFiles).toEqual(expect.arrayContaining([route, 'src/shared.ts']))
  expect(result.inputFiles).not.toContain('output/shared.js')
  expect(result.toolchainVersion).toMatch(/^7\./)
  const url = pathToFileURL(join(projectRoot, result.entries.get(route)!)).href
  const output = execFileSync(process.execPath, [
    '--input-type=module', '-e', 'console.log((await import(process.argv[1])).GET())', url,
  ], { encoding: 'utf8', cwd: projectRoot })
  expect(output.trim()).toBe('7 TS')
}, 20_000)

it('distinguishes an allowJs input from its emitted JavaScript copy', async () => {
  const options = await setup({ allowJs: true })
  await put('src/local-helper.js', 'export const label = "handwritten"')
  await put(route, 'import { label } from "../local-helper.js"\nexport const GET = () => label')
  const result = await adapter.buildTypeScript(options)
  expect(result.inputFiles).toContain('src/local-helper.js')
  expect(result.files).toContain('output/local-helper.js')
  expect(result.files).not.toContain('src/local-helper.js')
}, 20_000)

it('maps the same paths on a second build of an incremental project', async () => {
  const options = await setup({ composite: true, declaration: true })
  const first = await adapter.buildTypeScript(options)
  const second = await adapter.buildTypeScript(options)
  expect(second.entries).toEqual(first.entries)
  expect(second.files).toEqual(first.files)
  expect(second.files).toContain('output/shared.d.ts')
}, 20_000)

it('loads a .js entry from a .ts route in a NodeNext ESM package', async () => {
  const options = await setup()
  await put('src/routes/route.ts', 'export const GET = () => "ESM"')
  const result = await adapter.buildTypeScript({ ...options, sourceFiles: ['src/routes/route.ts'] })
  expect(result.entries.get('src/routes/route.ts')).toBe('output/routes/route.js')
  const url = pathToFileURL(join(projectRoot, result.entries.get('src/routes/route.ts')!)).href
  const output = execFileSync(process.execPath, [
    '--input-type=module', '-e', 'console.log((await import(process.argv[1])).GET())', url,
  ], { encoding: 'utf8', cwd: projectRoot })
  expect(output.trim()).toBe('ESM')
}, 20_000)

it('rejects CommonJS route output with its original path', async () => {
  const options = await setup()
  await put('src/routes/route.cts', 'export const GET = () => "CJS"')
  execFileSync(process.execPath, [
    join(dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
    '--project', join(projectRoot, options.tsconfig), '--pretty', 'false',
    '--tsBuildInfoFile', join(projectRoot, 'buildinfo.tsbuildinfo'),
  ], { cwd: projectRoot, encoding: 'utf8' })
  await expect(adapter.buildTypeScript({ ...options, sourceFiles: ['src/routes/route.cts'] })).rejects.toThrow(
    /Node-loadable ESM.*route\.cts.*route\.cjs/,
  )
}, 20_000)

it('reports diagnostics from the original route when compilation fails', async () => {
  const options = await setup({}, 'export const GET = (): number => Label.Value')
  await expect(adapter.buildTypeScript(options)).rejects.toThrow(/route\.mts\(\d+,\d+\).*TS2322/s)
}, 20_000)

it('rejects a project explicitly configured for no emit', async () => {
  const options = await setup({ noEmit: true })
  await expect(adapter.buildTypeScript(options)).rejects.toThrow(/noEmit.*route\.mts/s)
}, 20_000)

it('rejects a route omitted by the actual compiler project even if an old output exists', async () => {
  const options = await setup()
  await adapter.buildTypeScript(options)
  await put('configs/tsconfig.json', JSON.stringify({ extends: '../base.json', files: ['../src/shared.ts'] }))
  await expect(adapter.buildTypeScript(options)).rejects.toThrow(/route\.mts/)
}, 20_000)
