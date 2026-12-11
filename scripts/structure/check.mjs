import { readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const code = /\.(?:[cm]?[jt]sx?|resi?|go)$/i
const violations = []
let checked = 0

async function inspect(directory, options = {}) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await inspect(path, { ...options, nested: true })
    } else if (entry.isFile() && code.test(entry.name)) {
      checked++
      const label = relative(root, path).replaceAll('\\', '/')
      if (entry.name.includes('-')) violations.push(label + ': use feature folders instead of hyphenated filenames')
      if (!options.nested && options.kind === 'test') violations.push(label + ': place tests in a feature folder')
      if (!options.nested && options.kind === 'src' && !['index.ts', 'cli.ts'].includes(entry.name)) {
        violations.push(label + ': only package entrypoints belong at the source root')
      }
    }
  }
}

for (const entry of await readdir(join(root, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  for (const kind of ['src', 'test']) await inspect(join(root, 'packages', entry.name, kind), { kind })
}
await inspect(join(root, 'scripts'))
for (const entry of await readdir(join(root, 'fixtures'), { withFileTypes: true })) {
  if (entry.isDirectory()) await inspect(join(root, 'fixtures', entry.name, 'src'))
}

if (violations.length) {
  console.error(violations.join('\n'))
  console.error('Found ' + violations.length + ' layout violations in ' + checked + ' code files.')
  process.exitCode = 1
} else {
  console.log('Verified feature folders and filenames in ' + checked + ' code files.')
}
