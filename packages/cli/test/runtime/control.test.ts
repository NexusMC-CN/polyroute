import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { readCurrentGeneration } from '../../src/generation/pointer.js'
import { commitGeneration, getPreviousGeneration } from '../../src/runtime/control.js'

const faults = vi.hoisted(() => ({ destination: '' }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (args[1] === faults.destination) throw new Error('injected pointer rename failure')
      return actual.rename(...args)
    },
  }
})
const roots: string[] = []
afterEach(async () => {
  faults.destination = ''
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'polyroute-pointer-'))
  roots.push(root)
  const directory = join(root, '.polyroute')
  await mkdir(directory)
  return { root, current: join(directory, 'current.json'), previous: join(directory, 'previous.json') }
}

it('keeps both successful generations unchanged when the atomic commit fails', async () => {
  const { root, current } = await setup()
  await commitGeneration(root, 'gen-a')
  await commitGeneration(root, 'gen-b')
  const snapshot = await readFile(current, 'utf8')
  faults.destination = current
  await expect(commitGeneration(root, 'gen-c')).rejects.toThrow('injected pointer rename failure')
  expect(await readFile(current, 'utf8')).toBe(snapshot)
  expect(await readCurrentGeneration(current)).toBe('gen-b')
  expect(await getPreviousGeneration(root)).toBe('gen-a')
})

it('reads legacy previous.json and migrates to one authoritative pointer on publication', async () => {
  const { root, current, previous } = await setup()
  await writeFile(current, JSON.stringify({ generationId: 'gen-b' }))
  await writeFile(previous, JSON.stringify({ generationId: 'gen-a' }))
  expect(await getPreviousGeneration(root)).toBe('gen-a')
  await commitGeneration(root, 'gen-c')
  expect(JSON.parse(await readFile(current, 'utf8'))).toEqual({ generationId: 'gen-c', previousGenerationId: 'gen-b' })
  expect(await getPreviousGeneration(root)).toBe('gen-b')
  expect(JSON.parse(await readFile(previous, 'utf8'))).toEqual({ generationId: 'gen-a' })
})

it('restores the entire pointer snapshot when a prepared Go publication is undone', async () => {
  const { root, current } = await setup()
  await commitGeneration(root, 'gen-a')
  await commitGeneration(root, 'gen-b')
  const snapshot = await readFile(current, 'utf8')
  const undo = await commitGeneration(root, 'gen-c')
  expect(typeof undo).toBe('function')
  await undo!()
  expect(await readFile(current, 'utf8')).toBe(snapshot)
  expect(await getPreviousGeneration(root)).toBe('gen-a')
})

it('does not resurrect stale legacy history on the first publication', async () => {
  const { root, previous } = await setup()
  await writeFile(previous, JSON.stringify({ generationId: 'stale' }))
  await commitGeneration(root, 'gen-a')
  await expect(getPreviousGeneration(root)).rejects.toThrow('No previous generation')
})

it('rejects a legacy previous record that is already equal to current', async () => {
  const { root, current, previous } = await setup()
  await writeFile(current, JSON.stringify({ generationId: 'gen-a' }))
  await writeFile(previous, JSON.stringify({ generationId: 'gen-a' }))
  await expect(getPreviousGeneration(root)).rejects.toThrow('No previous generation')
})

it.each([
  { generationId: 'gen-a', previousGenerationId: 'gen-a' },
  { generationId: 'gen-a', previousGenerationId: '../escape' },
  { generationId: 'gen-a', previousGenerationId: 42 },
  { generationId: 'gen-a', unexpected: true },
])('rejects malformed pointer state before replacing it: %j', async value => {
  const { root, current } = await setup()
  const contents = JSON.stringify(value)
  await writeFile(current, contents)
  await expect(commitGeneration(root, 'gen-b')).rejects.toThrow()
  expect(await readFile(current, 'utf8')).toBe(contents)
})

it('keeps history for an unchanged publication and toggles successful rollbacks', async () => {
  const { root } = await setup()
  await commitGeneration(root, 'gen-a')
  await commitGeneration(root, 'gen-b')
  await commitGeneration(root, 'gen-b')
  expect(await getPreviousGeneration(root)).toBe('gen-a')
  await commitGeneration(root, await getPreviousGeneration(root))
  expect(await getPreviousGeneration(root)).toBe('gen-b')
  await commitGeneration(root, await getPreviousGeneration(root))
  expect(await getPreviousGeneration(root)).toBe('gen-a')
})
