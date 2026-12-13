import { assertMethodExport, isMethodName, methodsFromExports, rescriptMethod, sortedMethods, type SourceRoute } from './types.js'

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
    } else if (current === '"' || current === '`' || (current === "'" && /^'(?:[^'\\\r\n]|\\[^\r\n]+)'/.test(source.slice(index)))) {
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

function publicBindings(sourcePath: string, source: string, strict: boolean): string[] {
  const names: string[] = []
  const tokens = tokenize(source)
  let privateBinding = false
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.depth !== 0) continue
    if (token.value === '@' && tokens[index + 1]?.value === 'private') privateBinding = true
    if (['module', 'type', 'external', 'exception', 'include', 'open'].includes(token.value)) privateBinding = false
    if (token.value !== 'let') continue
    const isPrivate = privateBinding
    privateBinding = false
    if (isPrivate) continue
    const binding = tokens[index + (tokens[index + 1]?.value === 'rec' ? 2 : 1)]
    if (!binding || binding.depth !== 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding.value)) {
      if (strict) throw new Error(`${sourcePath}: route bindings must use a simple identifier after let`)
      continue
    }
    names.push(binding.value)
  }
  return names
}

export function scanRescriptRoute(sourcePath: string, source: string, strict = true, signature?: string): SourceRoute | undefined {
  const exports = new Map<string, string>()
  const visible = signature === undefined ? undefined : new Set(publicBindings(sourcePath + 'i', signature, false))
  for (const name of publicBindings(sourcePath, source, strict)) {
    if (visible && !visible.has(name)) continue
    if (!strict && !isMethodName(name)) continue
    const method = rescriptMethod(name)
    if (!method) assertMethodExport(sourcePath, name)
    if (name !== method!.toLowerCase()) {
      throw new Error(`${sourcePath}: unknown route export ${JSON.stringify(name)}; ReScript route bindings use lowercase method names`)
    }
    if (exports.has(method!)) throw new Error(`${sourcePath}: duplicate ${method} route binding`)
    exports.set(method!, name)
  }
  const mapped = methodsFromExports(sourcePath, exports)
  if (Object.keys(mapped).length === 0) {
    if (strict) throw new Error(`${sourcePath}: route must export at least one HTTP method`)
    return undefined
  }
  return { source: sourcePath, language: 'rescript', methods: sortedMethods(mapped), exports: mapped }
}
