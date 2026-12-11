import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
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
