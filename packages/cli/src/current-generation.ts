import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

function validateGenerationId(generationId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(generationId)) {
    throw new Error('Invalid generation ID')
  }
}

/** Read the small durable pointer used by CLI startup to select the active immutable build. */
export async function readCurrentGeneration(pointerPath: string): Promise<string> {
  const contents = await readFile(pointerPath, 'utf8')
  let value: unknown
  try {
    value = JSON.parse(contents)
  } catch (error) {
    throw new Error('Current generation pointer is invalid JSON', { cause: error })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== 1 || typeof (value as { generationId?: unknown }).generationId !== 'string') {
    throw new Error('Current generation pointer must contain only a generationId')
  }
  const generationId = (value as { generationId: string }).generationId
  validateGenerationId(generationId)
  return generationId
}

/** Replace the pointer via a same-directory rename so readers never observe a partial value. */
export async function writeCurrentGeneration(pointerPath: string, generationId: string): Promise<void> {
  validateGenerationId(generationId)
  await mkdir(dirname(pointerPath), { recursive: true })
  const temporaryPath = `${pointerPath}.${randomUUID()}.tmp`
  const file = await open(temporaryPath, 'wx')
  try {
    try {
      await file.writeFile(JSON.stringify({ generationId }) + '\n', 'utf8')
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
