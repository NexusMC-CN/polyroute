import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { collectNodeArtifacts } from '../../src/build/artifact.js'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

async function fixture(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'polyroute-artifacts-')))
  roots.push(root)
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), contents)
  }
  return root
}

async function stage(root: string, entry: string) {
  const staged = await fixture({})
  for (const file of (await collectNodeArtifacts(root, [entry])).files) {
    const destination = join(staged, file.destinationPath)
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(file.sourcePath, destination)
  }
  return createRequire(join(staged, 'package.json'))('./' + entry)
}

it('collects static CommonJS dependencies, package main and JSON without executing the module', async () => {
  const root = await fixture({
    'package.json': '{"type":"commonjs"}',
    'entry.cjs': 'const local = require("./lib"); require("node:fs"); throw new Error("must not execute")',
    'lib/package.json': '{"main":"helper.cjs"}',
    'lib/helper.cjs': 'module.exports = require("./values").value',
    'lib/values.json': '{"value":1}',
  })
  const result = await collectNodeArtifacts(root, ['entry.cjs'])
  expect(result.files.map(file => file.destinationPath)).toEqual([
    'entry.cjs', 'lib/helper.cjs', 'lib/package.json', 'lib/values.json', 'package.json',
  ])
  await writeFile(join(root, 'lib/values.json'), '{"value":2}')
  expect((await collectNodeArtifacts(root, ['entry.cjs'])).digest).not.toBe(result.digest)
  expect(await readFile(join(root, 'lib/values.json'), 'utf8')).toBe('{"value":2}')
})

it('does not parse require calls in strings or comments as dependencies', async () => {
  const root = await fixture({ 'entry.cjs': 'const text = `require("./absent.cjs")`; /* require("./missing.cjs") */' })
  expect((await collectNodeArtifacts(root, ['entry.cjs'])).files.map(file => file.destinationPath)).toEqual(['entry.cjs'])
})

it('reports the importing source and missing CommonJS dependency', async () => {
  const root = await fixture({ 'entry.cjs': 'require("./missing.cjs")' })
  await expect(collectNodeArtifacts(root, ['entry.cjs'])).rejects.toThrow(/entry\.cjs.*missing\.cjs/)
})

it('uses one canonical project boundary when the application root has a filesystem alias', async () => {
  const root = await fixture({ 'entry.cjs': 'module.exports = 1' })
  const parent = await mkdtemp(join(tmpdir(), 'polyroute-artifacts-alias-'))
  roots.push(parent)
  const alias = join(parent, 'application')
  await symlink(root, alias, 'junction')
  expect((await collectNodeArtifacts(alias, ['entry.cjs'])).files.map(file => file.destinationPath)).toEqual(['entry.cjs'])
})

it('retains ESM dynamic imports and URL resources alongside CommonJS references', async () => {
  const root = await fixture({
    'entry.mjs': 'import("./helper.cjs"); new URL("./template.txt", import.meta.url)',
    'helper.cjs': 'module.exports = require("./value.json")',
    'value.json': '{}',
    'template.txt': 'hello',
  })
  expect((await collectNodeArtifacts(root, ['entry.mjs'])).files.map(file => file.destinationPath)).toEqual([
    'entry.mjs', 'helper.cjs', 'template.txt', 'value.json',
  ])
})

it.each([
  ['value.json', 'data/value.json', '{"value":42}'],
  ['../value.cjs', 'value.cjs', 'module.exports = { value: 42 }'],
] as const)('preserves directory package metadata when main is %s', async (main, target, contents) => {
  const root = await fixture({
    'entry.cjs': 'module.exports = require("./data")',
    'data/package.json': JSON.stringify({ main }),
    [target]: contents,
  })
  expect(createRequire(join(root, 'package.json'))('./entry.cjs')).toEqual({ value: 42 })
  expect(await stage(root, 'entry.cjs')).toEqual({ value: 42 })
})

it.each([
  ['entry.cjs', 'module', 'function value(a, a) { return a }; module.exports = { value: value(1, 42) }'],
  ['entry.js', 'commonjs', 'function value(a, a) { return a }; module.exports = { value: value(1, 42) }'],
  ['entry.cjs', 'module', 'var await = 42; module.exports = { value: await }'],
  ['entry.js', 'commonjs', 'var await = 42; module.exports = { value: await }'],
  ['entry.js', undefined, 'var await = 42; module.exports = { value: await }'],
] as const)('stages %s with package type %s and legal CommonJS syntax %s', async (entry, type, source) => {
  const root = await fixture({
    'package.json': JSON.stringify({ type }),
    [entry]: source,
  })
  expect(createRequire(join(root, 'package.json'))('./' + entry)).toEqual({ value: 42 })
  expect(await stage(root, entry)).toEqual({ value: 42 })
})

it('stages JavaScript ESM selected by Node syntax detection without an explicit package type', async () => {
  const root = await fixture({
    'package.json': '{}',
    'entry.js': 'export const value = 42',
  })
  expect((await stage(root, 'entry.js')).value).toBe(42)
})

it('preserves CommonJS wrapper new.target syntax', async () => {
  const root = await fixture({ 'entry.cjs': 'module.exports = { value: new.target }' })
  expect(createRequire(join(root, 'package.json'))('./entry.cjs')).toEqual({ value: undefined })
  expect(await stage(root, 'entry.cjs')).toEqual({ value: undefined })
})

it('uses the nearest package type for JavaScript dependencies', async () => {
  const root = await fixture({
    'package.json': '{"type":"module"}',
    'entry.cjs': 'module.exports = require("./nested/value.js")',
    'nested/package.json': '{"type":"commonjs"}',
    'nested/value.js': 'function value(a, a) { return a }; module.exports = { value: value(1, 42) }',
  })
  expect(await stage(root, 'entry.cjs')).toEqual({ value: 42 })
})

it('preserves Node package metadata with a UTF-8 BOM', async () => {
  const root = await fixture({
    'package.json': '{"type":"module"}',
    'entry.cjs': 'module.exports = require("./nested/value.js")',
    'nested/package.json': '\ufeff{"type":"commonjs"}',
    'nested/value.js': 'module.exports = { value: 42 }',
  })
  expect(createRequire(join(root, 'package.json'))('./entry.cjs')).toEqual({ value: 42 })
  expect(await stage(root, 'entry.cjs')).toEqual({ value: 42 })
})

it.each([
  ['entry.mjs', 'commonjs', 'return 42'],
  ['entry.js', 'module', 'function value(a, a) { return a }'],
] as const)('rejects script-only syntax in the ESM file %s', async (entry, type, source) => {
  const root = await fixture({ 'package.json': JSON.stringify({ type }), [entry]: source })
  await expect(collectNodeArtifacts(root, [entry])).rejects.toThrow(/cannot parse Node module/)
})
