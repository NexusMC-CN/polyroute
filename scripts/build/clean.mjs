import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
let cleaned = 0
for (const entry of await readdir(join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const directory = join(root, 'packages', entry.name)
  await rm(join(directory, 'dist'), { recursive: true, force: true })
  await rm(join(directory, 'tsconfig.tsbuildinfo'), { force: true })
  cleaned++
}
await rm(join(root, 'tsconfig.tsbuildinfo'), { force: true })
console.log('Removed emitted output and TypeScript build caches from ' + cleaned + ' packages.')
