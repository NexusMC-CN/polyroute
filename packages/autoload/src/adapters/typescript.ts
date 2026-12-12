import { parse } from '@babel/parser'
import { assertMethodExport, isMethodName, methodsFromExports, sortedMethods, type SourceRoute } from './types.js'

export function scanTypeScriptRoute(sourcePath: string, source: string, strict = true): SourceRoute | undefined {
  const ast = parse(source, { sourceType: 'unambiguous', plugins: ['typescript'] })
  const exports = new Map<string, string>()
  let hasExportAll = false
  const addExport = (exportedName: string, localName: string) => {
    if (!strict && !isMethodName(exportedName)) return
    assertMethodExport(sourcePath, exportedName)
    if (exports.has(exportedName)) throw new Error(`${sourcePath}: duplicate ${exportedName} route export`)
    exports.set(exportedName, localName)
  }

  for (const statement of ast.program.body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      addExport('default', statement.declaration.type === 'Identifier' ? statement.declaration.name : 'default')
    } else if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
      if (statement.declaration && 'declare' in statement.declaration && statement.declaration.declare) continue
      if (statement.declaration?.type === 'FunctionDeclaration' || statement.declaration?.type === 'ClassDeclaration') {
        if (statement.declaration.id) addExport(statement.declaration.id.name, statement.declaration.id.name)
      } else if (statement.declaration?.type === 'VariableDeclaration') {
        for (const item of statement.declaration.declarations) {
          if (item.id.type === 'Identifier') addExport(item.id.name, item.id.name)
        }
      } else if (statement.declaration?.type === 'TSEnumDeclaration') {
        addExport(statement.declaration.id.name, statement.declaration.id.name)
      }
      for (const specifier of statement.specifiers) {
        if (specifier.type !== 'ExportSpecifier' || specifier.exportKind === 'type') continue
        const exportName = specifier.exported.type === 'Identifier' ? specifier.exported.name : specifier.exported.value
        addExport(exportName, exportName)
      }
    } else if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
      hasExportAll = true
    }
  }

  if (hasExportAll && (strict || exports.size > 0)) throw new Error(`${sourcePath}: export * is not supported for route handlers`)
  const mapped = methodsFromExports(sourcePath, exports)
  if (Object.keys(mapped).length === 0) {
    if (strict) throw new Error(`${sourcePath}: route must export at least one HTTP method`)
    return undefined
  }
  return { source: sourcePath, language: 'typescript', methods: sortedMethods(mapped), exports: mapped }
}
