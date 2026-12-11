import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, rename, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { validatePocRouteNames } from '../support/route/name.js'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const fixture = join(repository, 'fixtures/rescript-mapping')
const require = createRequire(import.meta.url)
const compiler = join(dirname(require.resolve('rescript/package.json')), 'cli/rescript.js')
const temporaryProjects: string[] = []
const usersSource = 'src/routes/users/route_UsersRoute.res'
const postsSource = 'src/routes/posts/route_PostsRoute.res'
const usersEntry = `${usersSource}.mjs`
const postsEntry = `${postsSource}.mjs`
const usersCmi = 'lib/bs/src/routes/users/route_UsersRoute.cmi'
const usersCmj = 'lib/bs/src/routes/users/route_UsersRoute.cmj'
const postsCmi = 'lib/bs/src/routes/posts/route_PostsRoute.cmi'
const postsCmj = 'lib/bs/src/routes/posts/route_PostsRoute.cmj'
// This explicit closure is fixture-specific, not a generic dependency scanner.
const artifactFiles = ['package.json', 'src/Shared.res.mjs', usersEntry, postsEntry, 'src/js/local/helper.js', 'src/assets/schema.json', 'src/assets/template.txt']

function run(project: string, args = ['build']) {
  const result = spawnSync(process.execPath, [compiler, ...args], {
    cwd: project,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  if (result.error) throw result.error
  return { status: result.status, output: `${result.stdout}${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, '') }
}

async function projectCopy() {
  const project = await mkdtemp(join(tmpdir(), 'polyroute-rescript-mapping-'))
  temporaryProjects.push(project)
  for (const file of ['package.json', 'rescript.json', 'src']) {
    await cp(join(fixture, file), join(project, file), {
      recursive: true,
      filter: path => !/\.res\.mjs$/.test(path),
    })
  }
  return project
}

async function supportedProject() {
  const project = await projectCopy()
  await rename(join(project, 'src/routes/users/route.res'), join(project, 'src/routes/users/route_UsersRoute.res'))
  await rename(join(project, 'src/routes/posts/route.res'), join(project, 'src/routes/posts/route_PostsRoute.res'))
  return project
}

async function files(directory: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    found.push(...(entry.isDirectory() ? await files(path) : [path]))
  }
  return found.sort()
}

async function emittedEntries(project: string) {
  const entries = (await files(join(project, 'src'))).filter(path => /\.res\.mjs$/.test(path))
  return entries.map(path => relative(project, path).replaceAll('\\', '/')).sort()
}

async function discoverCompilerEntry(project: string, source: string) {
  const result = run(project, ['compiler-args', source])
  expect(result.status, result.output).toBe(0)
  const { compiler_args: args } = JSON.parse(result.output) as { compiler_args: string[] }
  const specIndex = args.indexOf('-bs-package-output')
  expect(specIndex).toBeGreaterThanOrEqual(0)
  const packageOutput = args[specIndex + 1]!
  const [format, directory, suffix, extra] = packageOutput.split(':')
  // The verified boundary is a relative in-source ESM output spec, without namespaces.
  expect(format).toBe('esmodule')
  expect(extra).toBeUndefined()
  expect(directory!.replaceAll('\\', '/')).toBe(dirname(source).replaceAll('\\', '/'))
  expect(suffix).toMatch(/\.mjs$/)
  const entry = join(directory!, `${basename(source, '.res')}${suffix}`).replaceAll('\\', '/')
  expect((await stat(join(project, entry))).isFile()).toBe(true)
  return { entry, packageOutput }
}

async function loadRoutes(project: string, users = usersEntry, posts = postsEntry) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const users = await import(${JSON.stringify(`./${users}`)}); const posts = await import(${JSON.stringify(`./${posts}`)}); console.log(JSON.stringify([users.get(), posts.get()]))`,
  ], { cwd: project, encoding: 'utf8', timeout: 10_000 })
  if (result.error) throw result.error
  return { status: result.status, output: `${result.stdout}${result.stderr}`, values: result.status === 0 ? JSON.parse(result.stdout.trim()) : undefined }
}

async function snapshot(project: string, relativePath: string) {
  const path = join(project, relativePath)
  const [content, info] = await Promise.all([readFile(path), stat(path)])
  return { hash: createHash('sha256').update(content).digest('hex'), mtimeMs: info.mtimeMs }
}

async function artifactId(project: string) {
  const hash = createHash('sha256')
  for (const path of [...artifactFiles, 'rescript.json', 'src/Shared.res', usersSource, postsSource].sort()) {
    hash.update(path).update('\0').update(await readFile(join(project, path))).update('\0')
  }
  return hash.digest('hex')
}

async function stageFixtureArtifact(project: string, generation: string, build: ReturnType<typeof run>) {
  if (build.status !== 0) throw new Error('Refusing to stage a failed ReScript build')
  const destination = join(project, 'artifacts', generation)
  for (const path of artifactFiles) {
    await mkdir(dirname(join(destination, path)), { recursive: true })
    await cp(join(project, path), join(destination, path), { errorOnExist: true, force: false })
  }
  return destination
}

async function replace(project: string, path: string, before: string, after: string) {
  const original = await readFile(join(project, path), 'utf8')
  expect(original).toContain(before)
  await writeFile(join(project, path), original.replace(before, after))
}

afterAll(async () => {
  for (const project of temporaryProjects) {
    if (dirname(resolve(project)) !== resolve(tmpdir()) || !basename(project).startsWith('polyroute-rescript-mapping-')) {
      throw new Error(`Unsafe PoC cleanup path: ${project}`)
    }
    await rm(project, { recursive: true, force: true })
  }
})

describe('ReScript 12.3.1 mapping PoC (real compiler)', () => {
  it('records the duplicate route.res baseline as unsupported', async () => {
    expect(run(repository, ['--version'])).toEqual({ status: 0, output: 'rescript 12.3.1\n' })
    const project = await projectCopy()
    const result = run(project)
    expect(result.status).not.toBe(0)
    expect(result.output).toContain('Duplicate module name: Route')
    expect(result.output.replaceAll('\\', '/')).toContain('src/routes/users/route.res')
    expect(result.output.replaceAll('\\', '/')).toContain('src/routes/posts/route.res')
    expect(await emittedEntries(project)).toEqual([])
  })

  it('rejects a generated-root projection when unchanged relative JS imports no longer resolve', async () => {
    const project = await projectCopy()
    const config = await readFile(join(project, 'rescript.json'), 'utf8')
    const generated = join(project, 'src/polyroute_generated')
    await mkdir(generated)
    for (const [route, module] of [['users', 'Route_Users_ab12'], ['posts', 'Route_Posts_cd34']]) {
      await rename(join(project, `src/routes/${route}/route.res`), join(generated, `${module}.res`))
    }
    const result = run(project)
    expect(result.status, result.output).toBe(0)
    expect(await readFile(join(project, 'rescript.json'), 'utf8')).toBe(config)
    const loaded = await loadRoutes(project, 'src/polyroute_generated/Route_Users_ab12.res.mjs', 'src/polyroute_generated/Route_Posts_cd34.res.mjs')
    expect(loaded.status).not.toBe(0)
    expect(loaded.output).toContain('ERR_MODULE_NOT_FOUND')
    expect(loaded.output.replaceAll('\\', '/')).toContain('/js/local/helper.js')
  })

  it('also rejects duplicate unique-name compiler modules with both original source paths', async () => {
    const project = await supportedProject()
    await cp(join(project, usersSource), join(project, 'src/routes/posts/route_UsersRoute.res'))
    const result = run(project)
    expect(result.status).not.toBe(0)
    expect(result.output).toContain('Duplicate module name: Route_UsersRoute')
    expect(result.output.replaceAll('\\', '/')).toContain(usersSource)
    expect(result.output.replaceAll('\\', '/')).toContain('src/routes/posts/route_UsersRoute.res')
  })

  it('compiles and executes unique-name routes with original configuration, Shared, JS and JSON', async () => {
    const project = await supportedProject()
    const config = await readFile(join(project, 'rescript.json'), 'utf8')
    const result = run(project)
    expect(result.status, result.output).toBe(0)
    expect(await readFile(join(project, 'rescript.json'), 'utf8')).toBe(config)
    expect(await emittedEntries(project)).toEqual([
      'src/Shared.res.mjs',
      'src/routes/posts/route_PostsRoute.res.mjs',
      'src/routes/users/route_UsersRoute.res.mjs',
    ])
    const loaded = await loadRoutes(project)
    expect(loaded.status, loaded.output).toBe(0)
    expect(loaded.values).toEqual(['shared:users-local', 'shared:posts-resource:posts-template'])
    const discovered = await discoverCompilerEntry(project, usersSource)
    expect(discovered.entry).toBe(usersEntry)
    console.log(JSON.stringify({ compilerEntry: discovered }))
    const users = await readFile(join(project, 'src/routes/users/route_UsersRoute.res.mjs'), 'utf8')
    expect(users).toContain('../../js/local/helper.js')
    expect(users).toContain('../../Shared.res.mjs')
    expect(await files(project)).toEqual(expect.arrayContaining([
      join(project, usersCmi), join(project, postsCmi), join(project, usersCmj), join(project, postsCmj),
    ]))
    expect(users).not.toContain('sourceMappingURL')
    expect((await files(project)).filter(path => path.endsWith('.map'))).toEqual([])
  })

  it('uses the project-selected suffix instead of assuming .js or .res.mjs', async () => {
    const project = await supportedProject()
    await replace(project, 'rescript.json', '.res.mjs', '.poc.mjs')
    const config = await readFile(join(project, 'rescript.json'), 'utf8')
    const result = run(project)
    expect(result.status, result.output).toBe(0)
    expect(await readFile(join(project, 'rescript.json'), 'utf8')).toBe(config)
    expect((await discoverCompilerEntry(project, usersSource)).entry).toBe('src/routes/users/route_UsersRoute.poc.mjs')
    expect((await files(join(project, 'src'))).filter(path => path.endsWith('.poc.mjs')).map(path => relative(project, path).replaceAll('\\', '/')).sort()).toEqual([
      'src/Shared.poc.mjs',
      'src/routes/posts/route_PostsRoute.poc.mjs',
      'src/routes/users/route_UsersRoute.poc.mjs',
    ])
    const loaded = await loadRoutes(project, usersEntry.replace('.res.mjs', '.poc.mjs'), postsEntry.replace('.res.mjs', '.poc.mjs'))
    expect(loaded.status, loaded.output).toBe(0)
    expect(loaded.values).toEqual(['shared:users-local', 'shared:posts-resource:posts-template'])
  })

  it('reuses compiler caches with no changes and preserves the other route after a single-route edit', async () => {
    const project = await supportedProject()
    const initial = run(project)
    expect(initial.status, initial.output).toBe(0)
    const cachedPaths = [usersEntry, postsEntry, usersCmi, usersCmj, postsCmi, postsCmj,
      'lib/ocaml/route_UsersRoute.cmi', 'lib/ocaml/route_UsersRoute.cmj',
      'lib/ocaml/route_PostsRoute.cmi', 'lib/ocaml/route_PostsRoute.cmj']
    const before = await Promise.all(cachedPaths.map(path => snapshot(project, path)))
    const repeated = run(project)
    expect(repeated.status, repeated.output).toBe(0)
    const unchanged = await Promise.all(cachedPaths.map(path => snapshot(project, path)))
    expect(unchanged).toEqual(before)

    await replace(project, usersSource, 'Shared.decorate(getLabel())', 'Shared.decorate(getLabel()) ++ ":edited"')
    const edited = run(project)
    expect(edited.status, edited.output).toBe(0)
    const after = await Promise.all(cachedPaths.map(path => snapshot(project, path)))
    expect(after[0]!.hash).not.toBe(before[0]!.hash)
    expect(after[1]).toEqual(before[1])
    expect(after[4]).toEqual(before[4])
    expect(after[5]).toEqual(before[5])
    expect(after[8]).toEqual(before[8])
    expect(after[9]).toEqual(before[9])
    expect((await loadRoutes(project)).values).toEqual(['shared:users-local:edited', 'shared:posts-resource:posts-template'])

    const incremental = await readFile(join(project, usersEntry), 'utf8')
    expect(run(project, ['clean']).status).toBe(0)
    const clean = run(project)
    expect(clean.status, clean.output).toBe(0)
    expect(await readFile(join(project, usersEntry), 'utf8')).toBe(incremental)
    expect((await loadRoutes(project)).values).toEqual(['shared:users-local:edited', 'shared:posts-resource:posts-template'])
    console.log(JSON.stringify({ noOp: repeated.output.trim(), oneRouteEdit: edited.output.trim(), unchangedPosts: before[1]!.hash,
      usersCompilerCache: { before: before[7], after: after[7] }, postsCompilerCache: { before: before[9], after: after[9] } }))
  })

  it('invalidates shared ReScript code and observes JS/resource changes in fresh immutable artifacts', async () => {
    const project = await supportedProject()
    const initial = run(project)
    expect(initial.status, initial.output).toBe(0)
    const firstId = await artifactId(project)
    const lastGood = await stageFixtureArtifact(project, 'last-good', initial)
    const originalShared = await snapshot(project, 'src/Shared.res.mjs')
    await replace(project, 'src/Shared.res', 'shared:', 'shared-v2:')
    const sharedChanged = run(project)
    expect(sharedChanged.status, sharedChanged.output).toBe(0)
    expect((await snapshot(project, 'src/Shared.res.mjs')).hash).not.toBe(originalShared.hash)
    expect((await loadRoutes(project)).values).toEqual(['shared-v2:users-local', 'shared-v2:posts-resource:posts-template'])
    const sharedId = await artifactId(project)
    expect(sharedId).not.toBe(firstId)

    const cachedBeforeJs = await snapshot(project, usersCmj)
    await replace(project, 'src/js/local/helper.js', 'users-local', 'users-js-v2')
    const jsChanged = run(project)
    expect(jsChanged.status, jsChanged.output).toBe(0)
    expect(await snapshot(project, usersCmj)).toEqual(cachedBeforeJs)
    expect((await loadRoutes(project)).values).toEqual(['shared-v2:users-js-v2', 'shared-v2:posts-resource:posts-template'])
    const jsId = await artifactId(project)
    expect(jsId).not.toBe(sharedId)

    await replace(project, 'src/assets/schema.json', 'posts-resource', 'posts-resource-v2')
    const resourceChanged = run(project)
    expect(resourceChanged.status, resourceChanged.output).toBe(0)
    expect(await snapshot(project, usersCmj)).toEqual(cachedBeforeJs)
    const resourceId = await artifactId(project)
    expect(resourceId).not.toBe(jsId)
    expect((await loadRoutes(project)).values).toEqual(['shared-v2:users-js-v2', 'shared-v2:posts-resource-v2:posts-template'])

    await replace(project, 'src/assets/template.txt', 'posts-template', 'posts-template-v2')
    const textChanged = run(project)
    expect(textChanged.status, textChanged.output).toBe(0)
    const textId = await artifactId(project)
    expect(textId).not.toBe(resourceId)
    const next = await stageFixtureArtifact(project, 'next', textChanged)
    expect((await loadRoutes(next)).values).toEqual(['shared-v2:users-js-v2', 'shared-v2:posts-resource-v2:posts-template-v2'])
    expect((await loadRoutes(lastGood)).values).toEqual(['shared:users-local', 'shared:posts-resource:posts-template'])
    const incrementalEntries = await Promise.all([usersEntry, postsEntry, 'src/Shared.res.mjs'].map(path => readFile(join(project, path), 'utf8')))
    expect(run(project, ['clean']).status).toBe(0)
    const clean = run(project)
    expect(clean.status, clean.output).toBe(0)
    expect(await Promise.all([usersEntry, postsEntry, 'src/Shared.res.mjs'].map(path => readFile(join(project, path), 'utf8')))).toEqual(incrementalEntries)
    expect((await loadRoutes(project)).values).toEqual(['shared-v2:users-js-v2', 'shared-v2:posts-resource-v2:posts-template-v2'])
    console.log(JSON.stringify({ artifactIds: { initial: firstId, shared: sharedId, js: jsId, resource: resourceId, text: textId }, sharedBuild: sharedChanged.output.trim(), jsBuild: jsChanged.output.trim(), resourceBuild: resourceChanged.output.trim(), textBuild: textChanged.output.trim() }))
  }, 120_000)

  it('reports the original unique-name source location and keeps the staged last-good artifact runnable', async () => {
    const project = await supportedProject()
    const initial = run(project)
    expect(initial.status, initial.output).toBe(0)
    const lastGood = await stageFixtureArtifact(project, 'last-good', initial)
    const stagedBefore = await snapshot(lastGood, usersEntry)
    await replace(project, usersSource, 'Shared.decorate(getLabel())', 'Shared.decorate(123)')
    const failed = run(project)
    expect(failed.status).not.toBe(0)
    expect(failed.output.replaceAll('\\', '/')).toContain(`${usersSource}:4:`)
    expect(failed.output).toContain('123')
    await expect(stageFixtureArtifact(project, 'failed', failed)).rejects.toThrow('Refusing to stage a failed ReScript build')
    expect(await readdir(join(project, 'artifacts'))).toEqual(['last-good'])
    expect(await snapshot(lastGood, usersEntry)).toEqual(stagedBefore)
    const loaded = await loadRoutes(lastGood)
    expect(loaded.status, loaded.output).toBe(0)
    expect(loaded.values).toEqual(['shared:users-local', 'shared:posts-resource:posts-template'])
    console.log(failed.output.trim())
  })
})

describe('unique-name preview acceptance boundary (PoC helper)', () => {
  it('accepts globally unique uppercase route module names', () => {
    expect(validatePocRouteNames([usersSource, postsSource], [usersSource, postsSource, 'src/Shared.res'])).toEqual([
      { source: usersSource, uniqueName: 'UsersRoute', compilerModule: 'Route_UsersRoute' },
      { source: postsSource, uniqueName: 'PostsRoute', compilerModule: 'Route_PostsRoute' },
    ])
  })

  it.each(['route.res', 'route_catalog.res', 'route_9Catalog.res', 'route_Catalog-route.res', 'route_.res'])('rejects unsupported route filename %s with source context', filename => {
    const path = `src/routes/catalog/${filename}`
    expect(() => validatePocRouteNames([path], [path])).toThrow(`${path}: preview requires route_<UniqueModuleName>.res`)
  })

  it.each(['src/routes/other/route_UsersRoute.res', 'src/Route_UsersRoute.res', 'src/UsersRoute.res'])('rejects a duplicate project module %s', duplicate => {
    expect(() => validatePocRouteNames([usersSource], [usersSource, duplicate])).toThrow(`conflicts with ${duplicate}`)
  })
})
