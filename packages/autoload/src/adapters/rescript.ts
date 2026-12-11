import { assertMethodExport, methodsFromExports, rescriptMethod, sortedMethods, type SourceRoute } from './types.js'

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
    if (/\s/.test(current)) {
      index++
    } else if (current === '/' && next === '/') {
      index = source.indexOf('\n', index + 2)
      if (index === -1) break
    } else if (current === '/' && next === '*') {
      index += 2
      let commentDepth = 1
      while (index < source.length && commentDepth > 0) {
        if (source[index] === '/' && source[index + 1] === '*') {
          commentDepth++
          index += 2
        } else if (source[index] === '*' && source[index + 1] === '/') {
          commentDepth--
          index += 2
        } else index++
      }
    } else if (current === '"' || current === "'" || current === '`') {
      const quote = current
      index++
      while (index < source.length) {
        if (source[index] === '\\') index += 2
        else if (source[index++] === quote) break
      }
    } else if (current === '(' || current === '[' || current === '{') {
      tokens.push({ value: current, depth })
      depth++
      index++
    } else if (current === ')' || current === ']' || current === '}') {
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

export function scanRescriptRoute(sourcePath: string, source: string): SourceRoute {
  const exports = new Map<string, string>()
  const tokens = tokenize(source)
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.depth !== 0 || token.value !== 'let') continue
    const binding = tokens[index + 1]
    if (!binding || binding.depth !== 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding.value)) {
      throw new Error(`${sourcePath}: route bindings must use a simple identifier after let`)
    }
    const method = rescriptMethod(binding.value)
    if (!method) assertMethodExport(sourcePath, binding.value)
    if (binding.value !== method!.toLowerCase()) {
      throw new Error(`${sourcePath}: unknown route export ${JSON.stringify(binding.value)}; ReScript route bindings use lowercase method names`)
    }
    if (exports.has(method!)) throw new Error(`${sourcePath}: duplicate ${method} route binding`)
    exports.set(method!, binding.value)
  }
  const mapped = methodsFromExports(sourcePath, exports)
  if (Object.keys(mapped).length === 0) throw new Error(`${sourcePath}: route must export at least one HTTP method`)
  return { source: sourcePath, language: 'rescript', methods: sortedMethods(mapped), exports: mapped }
}
