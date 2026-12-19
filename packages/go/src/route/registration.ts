import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { deriveRegisteredGoRouteId, HTTP_METHODS, validateRouteSet, type HttpMethod, type RuntimeRoute } from '@nexusmc-cn/polyroute-core'
import { inspectGatewayMiddleware } from '../gateway/middleware.js'
import { executeReadOnlyGo, resolveGoBuildContext } from '../gateway/module.js'
import { createGoBuildId, prepareGoStagingDirectory } from '../package/staging.js'
import { isGoImportPath, removeGeneratedDirectories } from '../package/map.js'

const execute = promisify(execFile)
const templatePath = fileURLToPath(new URL('../../templates/gateway/registration.go', import.meta.url))
export interface GoRouteRegistration { package: string; function: string }
export type RegisteredGoRoute = Extract<RuntimeRoute, { runtime: 'go' }>
export interface GoRegistrationCatalog { routes: RegisteredGoRoute[]; digest: string }
export interface GoRegistrationOptions { namespace?: string; goModuleDir?: string; goFlags?: string }
function hash(value: string) { return createHash('sha256').update(value).digest('hex') }
export function validateGoRegistrations(entries: readonly GoRouteRegistration[]) {
  const seen = new Set<string>()
  if (!Array.isArray(entries)) throw new Error('Go route registrations must be an array')
  for (const entry of entries) {
    if (!entry || typeof entry.package !== 'string' || !isGoImportPath(entry.package) || ['std','cmd','tool','work','all'].includes(entry.package)
      || typeof entry.function !== 'string' || !/^[A-Z][A-Za-z0-9_]*$/.test(entry.function)) throw new Error('Invalid Go route registration package/function')
    const key = entry.package + '#' + entry.function
    if (seen.has(key)) throw new Error('Duplicate Go route registration: ' + key)
    seen.add(key)
  }
}
export async function inspectGoRegistrations(projectRoot: string, registrations: readonly GoRouteRegistration[], options: GoRegistrationOptions = {}) {
  validateGoRegistrations(registrations)
  const root = await realpath(projectRoot)
  const host = await realpath(resolve(root, options.goModuleDir ?? '.'))
  const inside = relative(root, host)
  if (isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep)) throw new Error('Go registration module must be inside the project')
  const context = await resolveGoBuildContext(host, options.goFlags)
  const inspected = await inspectGatewayMiddleware(root, host, registrations, options.goFlags, context)
  const template = await readFile(templatePath, 'utf8')
  // Cache content and build policy, not the checkout's absolute location.
  const policy = { mode: context.mode, flags: context.flags, workspace: Boolean(context.workspace) }
  return { ...inspected, host, context, digest: hash(JSON.stringify([inspected.digest, registrations, options.namespace ?? 'app', policy, template, 'registration-v1'])) }
}
/** Generate calls against structural Go interfaces; no application SDK is required. */
export async function registrationSource(entries: readonly GoRouteRegistration[], catalog: readonly RegisteredGoRoute[] = []) {
  validateGoRegistrations(entries)
  const packages = [...new Set(entries.map(entry => entry.package))]
  const imports = packages.map((path, i) => 'registrationpkg_' + i + ' ' + JSON.stringify(path)).join('\n')
  const calls = entries.map(entry => {
    const functionName = 'registrationpkg_' + packages.indexOf(entry.package) + '.' + entry.function
    return '{ signature := reflect.TypeOf(' + functionName + '); if signature.NumIn() != 1 || signature.NumOut() != 0 || signature.IsVariadic() { return nil, fmt.Errorf(' + JSON.stringify('invalid Go route registration signature: ' + entry.package + '#' + entry.function + ' requires one Registrar argument and no return values') + ') }; collector := &routeCollector{source: ' + JSON.stringify(entry.package + '#' + entry.function)
      + '}; ' + functionName + '(collector); collector.mu.Lock(); if collector.err != nil { collector.mu.Unlock(); return nil, collector.err }; result = append(result, collector.routes...); collector.mu.Unlock() }'
  }).join('\n')
  const expected = catalog.map(route => JSON.stringify(route.source + '\0' + route.method + '\0' + route.path) + ': ' + JSON.stringify(route.handlerKey) + ',').join('\n')
  const template = await readFile(templatePath, 'utf8')
  // JSON emits \u0000, which Go accepts in interpreted string literals.
  return template.replace('"fmt"', '"fmt"\n' + imports).replace('// @@REGISTRATIONS@@', () => calls).replace('// @@EXPECTED@@', () => expected)
}
export async function discoverGoRoutes(projectRoot: string, registrations: readonly GoRouteRegistration[], options: GoRegistrationOptions = {}): Promise<GoRegistrationCatalog> {
  if (registrations.length === 0) return { routes: [], digest: '' }
  const before = await inspectGoRegistrations(projectRoot, registrations, options)
  const staging = await prepareGoStagingDirectory(before.root, createGoBuildId())
  try {
    const directory = join(staging, 'discovery')
    await mkdir(directory)
    await writeFile(join(directory, 'registration.go'), await registrationSource(registrations))
    await writeFile(join(directory, 'main.go'), 'package main\nimport("encoding/json";"net/http";"os")\nvar handlerRegistry=map[string]http.HandlerFunc{}\nfunc main(){ routes,err:=collectRegisteredRoutes();if err!=nil {panic(err)}; metadata:=[]registrationMetadata{};for _,r:=range routes{metadata=append(metadata,r.registrationMetadata)}; data,err:=json.Marshal(metadata);if err!=nil{panic(err)};if err=os.WriteFile(os.Args[1],data,0600);err!=nil{panic(err)} }\n')
    const binary = join(staging, process.platform === 'win32' ? 'discover.exe' : 'discover')
    const env = { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: before.context.flags }
    await executeReadOnlyGo(['build', '-mod=' + before.context.mode, '-trimpath', '-buildvcs=false', '-o', binary, './' + relative(before.host, directory).split(sep).join('/')], before.host, before.context, { timeout: 120000, maxBuffer: 4 * 1024 * 1024 })
    const catalogFile = join(staging, 'catalog.json')
    await execute(binary, [catalogFile], { cwd: before.host, env, windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 })
    const raw: unknown = JSON.parse(await readFile(catalogFile, 'utf8'))
    if (!Array.isArray(raw) || raw.length > 4096) throw new Error('Invalid Go route registration catalog')
    const sources = new Set(registrations.map(entry => entry.package + '#' + entry.function))
    const routes: RegisteredGoRoute[] = raw.map((route: { source?: unknown; method?: unknown; path?: unknown }) => {
      if (!route || typeof route.source !== 'string' || !sources.has(route.source) || typeof route.path !== 'string'
        || !(HTTP_METHODS as readonly unknown[]).includes(route.method) || route.path.includes('*')) throw new Error('Invalid Go route registration method/path; Go wildcard routes are unsupported')
      return { id: deriveRegisteredGoRouteId(options.namespace ?? 'app', route.source, route.path), source: route.source, path: route.path, method: route.method as HttpMethod,
        language: 'go' as const, runtime: 'go' as const, handlerKey: 'registered_' + hash(JSON.stringify([route.source, route.method, route.path])).slice(0, 24) }
    }).sort((a, b) => a.handlerKey.localeCompare(b.handlerKey, 'en'))
    const conflicts = validateRouteSet(routes.map(route => ({ ...route, methods: [route.method] })))
    if (conflicts.length) throw new Error('Go route registration collision: ' + JSON.stringify(conflicts[0]))
    const after = await inspectGoRegistrations(projectRoot, registrations, options)
    if (after.digest !== before.digest) throw new Error('Go registration inputs changed during discovery')
    return { routes, digest: before.digest }
  } finally { await removeGeneratedDirectories(await realpath(projectRoot), [staging]) }
}
