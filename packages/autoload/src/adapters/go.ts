import { assertMethodExport, methodsFromExports, sortedMethods, type SourceRoute } from './types.js'

interface Token {
  value: string
  depth: number
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  let depth = 0
  while (index < source.length) {
    const current = source[index]!
    const next = source[index + 1]
    if (/\s/.test(current)) index++
    else if (current === '/' && next === '/') {
      index = source.indexOf('\n', index + 2)
      if (index === -1) break
    } else if (current === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index++
      index = Math.min(source.length, index + 2)
    } else if (current === '"' || current === '`' || current === "'") {
      const quote = current
      index++
      while (index < source.length) {
        if (quote !== '`' && source[index] === '\\') index += 2
        else if (source[index++] === quote) break
      }
    } else if (current === '{') {
      tokens.push({ value: current, depth })
      depth++
      index++
    } else if (current === '}') {
      depth = Math.max(0, depth - 1)
      tokens.push({ value: current, depth })
      index++
    } else if (/[A-Za-z_]/.test(current)) {
      const start = index++
      while (index < source.length && /[A-Za-z0-9_]/.test(source[index]!)) index++
      tokens.push({ value: source.slice(start, index), depth })
    } else {
      tokens.push({ value: current, depth })
      index++
    }
  }
  return tokens
}

export function scanGoRoute(sourcePath: string, source: string): SourceRoute {
  const tokens = tokenize(source)
  const packageIndex = tokens.findIndex((token) => token.depth === 0 && token.value === 'package')
  const packageName = tokens[packageIndex + 1]?.value
  if (packageIndex < 0 || !packageName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(packageName)) {
    throw new Error(`${sourcePath}: missing or invalid Go package declaration`)
  }

  const exports = new Map<string, string>()
  for (let index = 0; index < tokens.length - 1; index++) {
    const token = tokens[index]!
    if (token.depth !== 0 || token.value !== 'func') continue
    let nameIndex = index + 1
    if (tokens[nameIndex]?.value === '(') {
      continue
    }
    const name = tokens[nameIndex]?.value
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    if (!/^[A-Z]/.test(name)) continue
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE'].includes(name)) continue
    assertMethodExport(sourcePath, name)
    if (exports.has(name)) throw new Error(`${sourcePath}: duplicate ${name} route declaration`)
    exports.set(name, name)
  }

  const mapped = methodsFromExports(sourcePath, exports)
  if (Object.keys(mapped).length === 0) throw new Error(`${sourcePath}: route.go must declare at least one HTTP method function`)
  return { source: sourcePath, language: 'go', methods: sortedMethods(mapped), exports: mapped, packageName }
}
