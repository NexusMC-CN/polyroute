import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const traversal = vi.hoisted(() => ({ reverse: false }))
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, readdir: async (...args: Parameters<typeof original.readdir>) => {
    const entries = await original.readdir(...args)
    return traversal.reverse ? entries.reverse() : entries
  } }
})
import * as autoload from '../../src/index.js'

const { scanRoutes, toBuildDescriptors } = autoload
const namespace = 'scanner-fixture'
const tsHandler = 'export const GET = () => ({ ok: true })'
const rescriptHandler = 'let get = () => "ok"'
const goHandler = `package account
import "net/http"
func GET(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }
`

async function fixture(files: Record<string, string>) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'polyroute-scan-'))
  await Promise.all(Object.entries(files).map(async ([file, contents]) => {
    const path = join(projectRoot, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, contents)
  }))
  return { projectRoot, namespace }
}

describe('route discovery', () => {
  it('discovers Go named catch-all routes and materializes the capture name', async () => {
    const source = 'src/routes/files/[...path]/route.go'
    const routes = await scanRoutes(await fixture({ [source]: goHandler }))
    expect(routes).toMatchObject([{ path: '/files/*', catchAllParam: 'path', methods: ['GET'] }])
    expect(toBuildDescriptors(routes, { nodeEntries: new Map(), goPackages: new Map([[source, { importPath: 'example.com/app/generated/files', goPackageKey: 'files' }]]) }))
      .toMatchObject([{ path: '/files/*', catchAllParam: 'path', runtime: 'go' }])
  })

  it('rejects a Go catch-all that would shadow a more specific Node route', async () => {
    const options = await fixture({
      'src/routes/files/[...path]/route.go': goHandler,
      'src/routes/files/read/Read.ts': tsHandler,
    })
    await expect(scanRoutes(options)).rejects.toThrow(/collision.*route\.go.*Read\.ts|collision.*Read\.ts.*route\.go/)
  })

  it('rejects catch-all name changes as a workaround for a same-method conflict', async () => {
    const options = await fixture({
      'src/routes/files/[...path]/route.go': goHandler,
      'src/routes/files/[...rest]/route.go': goHandler,
    })
    await expect(scanRoutes(options)).rejects.toThrow(/route collision/)
  })

  it('continues rejecting Node filesystem catch-all directories', async () => {
    const options = await fixture({ 'src/routes/files/[...path]/Read.ts': tsHandler })
    await expect(scanRoutes(options)).rejects.toThrow(/Invalid route directory/)
  })

  it('discovers freely named Node routes by their method exports and directory', async () => {
    const options = await fixture({
      'src/routes/users/Users.res': 'let label = "users"\nlet get = () => label',
      'src/routes/users/Create.ts': 'export const label = "created"; export const POST = () => label',
      'src/routes/health/route.ts': tsHandler,
    })
    const routes = await scanRoutes({ ...options, prefix: '/api' })
    expect(routes.map(({ path, source, methods }) => ({ path, source, methods }))).toEqual([
      { path: '/api/health', source: 'src/routes/health/route.ts', methods: ['GET'] },
      { path: '/api/users', source: 'src/routes/users/Create.ts', methods: ['POST'] },
      { path: '/api/users', source: 'src/routes/users/Users.res', methods: ['GET'] },
    ])
  })

  it('skips helper modules, declarations and nonpublic methods without executing sources', async () => {
    const options = await fixture({
      'src/routes/health/Health.res': rescriptHandler,
      'src/routes/[bad-id]/values.ts': 'throw new Error("must not execute"); export const value = 42; export default value',
      'src/routes/[bad-id]/types.d.ts': 'export declare const GET: () => void',
      'src/routes/[bad-id]/Helper.res': 'let value = "let get = () => 1"\nmodule Nested = {let get = () => 1}',
      'src/routes/[bad-id]/Private.res': '@private let get = () => "private"\nlet value = 1',
      'src/routes/[bad-id]/comments.ts': '// export const GET = () => 1\nexport type GET = string',
      'src/routes/[bad-id]/Nested.ts': 'export const value = "export const GET = 1"; function helper() { const GET = () => 1 }',
    })
    expect(await scanRoutes(options)).toMatchObject([{ source: 'src/routes/health/Health.res', path: '/health' }])
    expect(await scanRoutes(options)).toHaveLength(1)
  })

  it('supports aliased TypeScript exports and ordinary ReScript generic helpers', async () => {
    const options = await fixture({
      'src/routes/items/_id/Read.ts': 'const read = () => 1; export {read as GET}; export const helper = 2',
      'src/routes/items/Create.res': "type box<'a> = {value: 'a}\nlet rec helper = value => value\n@private let privateValue = 2\nlet post = () => helper(privateValue)",
    })
    expect(await scanRoutes({ ...options, routeParams: true })).toMatchObject([
      { path: '/items/:id', methods: ['GET'], exports: { GET: 'GET' } },
      { path: '/items', methods: ['POST'], exports: { POST: 'post' } },
    ])
  })

  it('uses ReScript interfaces to distinguish public methods from hidden helper bindings', async () => {
    const options = await fixture({
      'src/routes/helpers/Helpers.res': 'let get = () => "hidden"\nlet label = get()',
      'src/routes/helpers/Helpers.resi': 'let label: string',
      'src/routes/users/Users.res': 'let get = () => "hidden"\nlet post = () => "public"',
      'src/routes/users/Users.resi': 'let post: unit => string',
    })
    expect((await scanRoutes(options)).map(({ path, methods }) => ({ path, methods }))).toEqual([
      { path: '/users', methods: ['POST'] },
    ])
  })

  it('reports method collisions between freely named files', async () => {
    const options = await fixture({
      'src/routes/users/First.ts': tsHandler,
      'src/routes/users/Second.res': rescriptHandler,
    })
    await expect(scanRoutes(options)).rejects.toThrow(/GET \/users route collision.*First\.ts.*Second\.res/)
  })

  it('does not reserve the old ReScript prefix-stripped module name', async () => {
    const options = await fixture({
      'src/routes/users/route_Users.res': rescriptHandler,
      'src/routes/posts/Users.res': 'let post = () => "ok"',
    })
    expect(await scanRoutes(options)).toHaveLength(2)
  })

  it('discovers all three languages, with static segments before parameters', async () => {
    const options = await fixture({
      'src/routes/users/me/route.go': goHandler,
      'src/routes/users/[id]/route.ts': `// export function FAKE() {}
        const get = () => 'export const FAKE = true'
        export { get as GET }
        export type { Handler } from '../helper.js'
        export async function PUT() {}`,
      'src/routes/groups/[id]/route.go': goHandler + `
        // func FAKE() {}
        type Helpers struct{}
        func (Helpers) POST() {}
        func BuildReply() { _ = \`func FAKE() {}\` }
      `,
      'src/routes/users/[id]/extra.go': 'package account\nfunc POST() {}',
      'src/routes/posts/route_PostsRoute.res': `/* let fake = 0 /* let nestedFake = 1 */ */
        @module("../../post.js")
        external label: unit => string = "label"
        let get = () => {
          let privateHelper = "let fake = 2"
          label() ++ privateHelper
        }
        let post = () => "ok"`,
    })
    const routes = await scanRoutes({ ...options, routesDir: 'src/routes' })
    expect(routes.map(({ id: _id, ...route }) => route)).toEqual([
      { path: '/groups/:id', source: 'src/routes/groups/[id]/route.go', language: 'go', methods: ['GET'], exports: { GET: 'GET' }, packageName: 'account' },
      { path: '/posts', source: 'src/routes/posts/route_PostsRoute.res', language: 'rescript', methods: ['GET', 'POST'], exports: { GET: 'get', POST: 'post' } },
      { path: '/users/me', source: 'src/routes/users/me/route.go', language: 'go', methods: ['GET'], exports: { GET: 'GET' }, packageName: 'account' },
      { path: '/users/:id', source: 'src/routes/users/[id]/route.ts', language: 'typescript', methods: ['GET', 'PUT'], exports: { GET: 'GET', PUT: 'PUT' } },
    ])
    expect(new Set(routes.map((route) => route.id)).size).toBe(4)
    expect(await scanRoutes({ ...options, routesDir: 'src/routes' })).toEqual(routes)
  })

  it('maps underscore directories when routeParams is enabled', async () => {
    const options = await fixture({ 'src/routes/users/_id/route.ts': tsHandler })
    expect(await scanRoutes({ ...options, routeParams: true })).toMatchObject([{ path: '/users/:id' }])
    expect(await scanRoutes(options)).toMatchObject([{ path: '/users/_id' }])
  })

  it('rejects a Node static route shadowed by a Go parameter route', async () => {
    const options = await fixture({
      'src/routes/users/me/route.ts': tsHandler,
      'src/routes/users/[id]/route.go': goHandler,
    })
    await expect(scanRoutes(options)).rejects.toThrow(/GET \/users\/:param route collision.*route\.ts.*route\.go/i)
  })

  it('reports both project-relative sources in a same-method parameter conflict', async () => {
    const options = await fixture({
      'src/routes/users/[userId]/route.ts': tsHandler,
      'src/routes/users/[id]/route.go': goHandler,
    })
    const error = await scanRoutes(options).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain('GET /users/:param')
    expect(String(error)).toContain('src/routes/users/[userId]/route.ts')
    expect(String(error)).toContain('src/routes/users/[id]/route.go')
  })

  it('reports the same conflict when filesystem enumeration order changes', async () => {
    const options = await fixture({
      'src/routes/users/me/route.ts': tsHandler,
      'src/routes/users/[id]/route.go': goHandler,
    })
    try {
      traversal.reverse = false
      const first = await scanRoutes(options).catch(String)
      traversal.reverse = true
      const second = await scanRoutes(options).catch(String)
      expect(second).toBe(first)
    } finally { traversal.reverse = false }
  })

  it('allows two languages to declare different methods on the same path', async () => {
    const options = await fixture({
      'src/routes/users/route.ts': tsHandler,
      'src/routes/users/route.go': goHandler.replace('func GET', 'func POST'),
    })
    expect(await scanRoutes(options)).toHaveLength(2)
  })

  it('uses only the configured route root and prunes generated and build output directories', async () => {
    const options = await fixture({
      'src/routes/route.ts': 'export default 42',
      'api/route.ts': tsHandler,
      'api/sibling/output/route.ts': tsHandler,
      ...Object.fromEntries(['node_modules', 'polyroute_generated', '.polyroute', 'dist', 'lib', 'outDir', 'output/build'].map(
        (dir) => [`api/${dir}/route.ts`, 'export default 42'],
      )),
    })
    const routes = await scanRoutes({ ...options, routesDir: 'api', excludedDirs: ['api/output'] })
    expect(routes.map(({ path }) => path)).toEqual(['/sibling/output', '/'])
  })

  it.each(['../', 'linked', 'linked/nested'])('rejects route root %s outside the project', async (routesDir) => {
    const options = await fixture({ 'app/route.ts': tsHandler })
    const outside = await fixture({ 'nested/route.ts': tsHandler })
    await symlink(outside.projectRoot, join(options.projectRoot, 'linked'), 'junction')
    await expect(scanRoutes({ ...options, routesDir })).rejects.toThrow(/outside|symbolic link/i)
  })

  it.each([false, true])('rejects nested directory links (within project: %s)', async (withinProject) => {
    const options = await fixture({ 'src/routes/route.ts': tsHandler, 'private/route.ts': tsHandler })
    const outside = await fixture({ 'route.ts': tsHandler })
    const target = withinProject ? join(options.projectRoot, 'private') : outside.projectRoot
    await symlink(target, join(options.projectRoot, 'src/routes/linked'), 'junction')
    await expect(scanRoutes(options)).rejects.toThrow(/src\/routes\/linked.*symbolic link/i)
  })

  it.each([
    ['route.ts', 'export const CONNECT = () => {}', 'CONNECT'],
    ['route.ts', 'export const get = () => {}', 'get'],
    ['route.ts', 'export default () => {}', 'default'],
    ['route.ts', 'export * from "./handlers.js"', 'export *'],
    ['route_InvalidExports.res', 'let connect = () => "ok"', 'connect'],
    ['route_UppercaseMethod.res', 'let GET = () => "ok"', 'GET'],
    ['route.go', goHandler.replace('func GET', 'func CONNECT'), 'CONNECT'],
    ['route.go', goHandler.replace('func GET', 'func TRACE'), 'TRACE'],
    ['Users.ts', 'export const get = () => {}', 'get'],
    ['Users.ts', 'export const CONNECT = () => {}', 'CONNECT'],
    ['Users.res', 'let GET = () => "ok"', 'GET'],
    ['Users.res', 'let trace = () => "ok"', 'trace'],
  ])('rejects an invalid route export in %s', async (filename, source, invalidExport) => {
    const options = await fixture({ [`src/routes/test/${filename}`]: source })
    const error = await scanRoutes(options).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain(`src/routes/test/${filename}`)
    expect(String(error)).toContain(invalidExport)
  })

  it.each(['route.res', 'route_test.res', 'route_1Test.res', 'route_.res', 'Users.res', 'users.res'])('accepts ReScript filename %s without a framework prefix rule', async (filename) => {
    const options = await fixture({ [`src/routes/test/${filename}`]: rescriptHandler })
    await expect(scanRoutes(options)).resolves.toMatchObject([{ path: '/test', methods: ['GET'] }])
  })

  it.each(['src/routes/other/route_Posts.res', 'src/routes/shared/Route_Posts.res'])(
    'reports both sources when a ReScript module collides with %s', async (secondSource) => {
      const options = await fixture({
        'src/routes/posts/route_Posts.res': rescriptHandler,
        [secondSource]: rescriptHandler,
      })
      const error = await scanRoutes(options).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toContain('src/routes/posts/route_Posts.res')
      expect(String(error)).toContain(secondSource)
    },
  )

  it('rejects duplicate ordinary ReScript module identities with both sources', async () => {
    const options = await fixture({
      'src/routes/posts/Posts.res': rescriptHandler,
      'src/routes/shared/posts.res': 'let label = "helper"',
    })
    await expect(scanRoutes(options)).rejects.toThrow(/Posts\.res.*posts\.res/s)
  })

  it('identifies the source file of an invalid directory parameter', async () => {
    const options = await fixture({ 'src/routes/[bad-id]/route.ts': tsHandler })
    await expect(scanRoutes(options)).rejects.toThrow(/src\/routes\/\[bad-id\]\/route\.ts.*parameter/)
  })

  it('ignores unrelated invalid ReScript modules and links outside the route tree', async () => {
    const options = await fixture({
      'src/routes/health/route.ts': tsHandler,
      'uncompiled/route.res': rescriptHandler,
      'uncompiled/route_bad.res': rescriptHandler,
    })
    const outside = await fixture({ 'route.ts': 'invalid route' })
    await symlink(outside.projectRoot, join(options.projectRoot, 'unrelated'), 'junction')
    await expect(scanRoutes(options)).resolves.toMatchObject([{ path: '/health' }])
  })

  it('defers non-route-tree module validation to the ReScript compiler adapter', async () => {
    const options = await fixture({
      'src/routes/posts/route_Posts.res': rescriptHandler,
      'uncompiled/Posts.res': rescriptHandler,
    })
    await expect(scanRoutes(options)).resolves.toMatchObject([{ path: '/posts' }])
  })
})

describe('build descriptor materialization', () => {
  it('uses real artifact paths, actual export names and the compiled Go package per method', async () => {
    const options = await fixture({
      'src/routes/a/route.ts': `${tsHandler}\nexport const POST = () => ({ ok: true })`,
      'src/routes/b/route_Beta.res': rescriptHandler,
      'src/routes/c/route.go': goHandler,
    })
    const routes = await scanRoutes(options)
    const descriptors = toBuildDescriptors(routes, {
      nodeEntries: new Map([['src/routes/a/route.ts', 'node/a/entry.js'], ['src/routes/b/route_Beta.res', 'node/b/route_Beta.custom.mjs']]),
      goPackages: new Map([['src/routes/c/route.go', { importPath: 'example.com/app/polyroute_generated/routes/route_abc123', goPackageKey: 'route_abc123' }]]),
    })
    expect(descriptors.map(({ id: _id, ...descriptor }) => descriptor)).toEqual([
      { language: 'typescript', runtime: 'node', method: 'GET', path: '/a', source: 'src/routes/a/route.ts', entry: 'node/a/entry.js', exportName: 'GET' },
      { language: 'typescript', runtime: 'node', method: 'POST', path: '/a', source: 'src/routes/a/route.ts', entry: 'node/a/entry.js', exportName: 'POST' },
      { language: 'rescript', runtime: 'node', method: 'GET', path: '/b', source: 'src/routes/b/route_Beta.res', entry: 'node/b/route_Beta.custom.mjs', exportName: 'get' },
      { language: 'go', runtime: 'go', method: 'GET', path: '/c', source: 'src/routes/c/route.go', packageName: 'account', importPath: 'example.com/app/polyroute_generated/routes/route_abc123', goPackageKey: 'route_abc123', handlerKey: expect.stringMatching(/^handler_[a-f0-9]{16}$/) },
    ])
  })

  it.each([
    ['src/routes/route_Health.res', rescriptHandler, /route_Health\.res.*emitted entry/],
    ['src/routes/route.go', goHandler, /route\.go.*Go package/],
  ])('requires an actual mapped build artifact for %s', async (source, contents, error) => {
    const routes = await scanRoutes(await fixture({ [source]: contents }))
    expect(() => toBuildDescriptors(routes, { nodeEntries: new Map(), goPackages: new Map() })).toThrow(error)
  })
})
