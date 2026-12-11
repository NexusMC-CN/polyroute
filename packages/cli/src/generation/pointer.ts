import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

function validateGenerationId(generationId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(generationId)) {
    throw new Error('Invalid generation ID')
  }
}

export interface GenerationPointer {
  generationId: string
  /** Absent on legacy pointers; null means explicitly no previous generation. */
  previousGenerationId?: string | null
}

export async function readGenerationPointer(pointerPath: string): Promise<GenerationPointer> {
  const contents = await readFile(pointerPath, 'utf8')
  let value: unknown
  try {
    value = JSON.parse(contents)
  } catch (error) {
    throw new Error('Current generation pointer is invalid JSON', { cause: error })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'generationId' && key !== 'previousGenerationId')
    || typeof (value as { generationId?: unknown }).generationId !== 'string') {
    throw new Error('Current generation pointer must contain a generationId and optional previousGenerationId')
  }
  const pointer = value as GenerationPointer
  validateGenerationId(pointer.generationId)
  if ('previousGenerationId' in pointer && pointer.previousGenerationId !== null) {
    if (typeof pointer.previousGenerationId !== 'string') throw new Error('Invalid previous generation ID')
    validateGenerationId(pointer.previousGenerationId)
    if (pointer.previousGenerationId === pointer.generationId) throw new Error('Previous generation must differ from current generation')
  }
  return pointer
}

/** Read the durable pointer used by CLI startup to select the active build. */
export async function readCurrentGeneration(pointerPath: string): Promise<string> {
  return (await readGenerationPointer(pointerPath)).generationId
}

/** Prepare a publication and return an exact snapshot restore for Go cutover. */
export async function commitGenerationPointer(pointerPath: string, generationId: string): Promise<(() => Promise<void>) | undefined> {
  const previous = await readGenerationPointer(pointerPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (previous?.generationId === generationId) return
  await writeGenerationPointer(pointerPath, { generationId, previousGenerationId: previous?.generationId ?? null })
  return async () => {
    if (previous) await writeGenerationPointer(pointerPath, previous)
    else await rm(pointerPath, { force: true })
  }
}

/** Replace the pointer via a same-directory rename so readers never observe a partial value. */
export async function writeCurrentGeneration(pointerPath: string, generationId: string): Promise<void> {
  await writeGenerationPointer(pointerPath, { generationId })
}

/** Both current and previous IDs share one atomic rename and one failure boundary. */
export async function writeGenerationPointer(pointerPath: string, pointer: GenerationPointer): Promise<void> {
  validateGenerationId(pointer.generationId)
  if (pointer.previousGenerationId !== undefined && pointer.previousGenerationId !== null) {
    validateGenerationId(pointer.previousGenerationId)
    if (pointer.previousGenerationId === pointer.generationId) throw new Error('Previous generation must differ from current generation')
  }
  await mkdir(dirname(pointerPath), { recursive: true })
  const temporaryPath = `${pointerPath}.${randomUUID()}.tmp`
  const file = await open(temporaryPath, 'wx')
  try {
    try {
      await file.writeFile(JSON.stringify(pointer) + '\n', 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporaryPath, pointerPath)
  } catch (error) {
    await rm(temporaryPath, { force: true })
    throw error
  }
}

export function assertSafeGenerationId(generationId: string): void {
  validateGenerationId(generationId)
}
