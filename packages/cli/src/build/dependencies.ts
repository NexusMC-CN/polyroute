import { parse } from 'acorn'

/** Discover literal require calls without evaluating code or matching comments and strings. */
export function relativeRequires(source: string, filename: string, sourceType: 'script' | 'module' | 'unambiguous'): string[] {
  const dependencies = new Set<string>()
  let ast: unknown
  try {
    if (sourceType === 'unambiguous') {
      try {
        ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true })
      } catch {
        ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
      }
    } else {
      ast = parse(source, { ecmaVersion: 'latest', sourceType, allowReturnOutsideFunction: sourceType === 'script' })
    }
  } catch (error) {
    throw new Error(filename + ': cannot parse Node module: ' + (error instanceof Error ? error.message : String(error)), { cause: error })
  }
  function visit(node: unknown): void {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) visit(child); return }
    const item = node as Record<string, unknown>
    if (item.type === 'CallExpression') {
      const callee = item.callee as Record<string, unknown> | undefined
      const args = item.arguments as Array<Record<string, unknown>>
      const argument = args[0]
      if (callee?.type === 'Identifier' && callee.name === 'require' && args.length === 1
        && argument?.type === 'Literal' && typeof argument.value === 'string'
        && (argument.value.startsWith('./') || argument.value.startsWith('../'))) {
        dependencies.add(argument.value)
      }
    }
    for (const child of Object.values(item)) visit(child)
  }
  visit(ast)
  return [...dependencies]
}
