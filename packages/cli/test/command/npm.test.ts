import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { buildCommand } from '../../dist/command/build.js'
import { runApplication, type StartedRuntime } from '../../dist/runtime/application.js'
import { rollbackCommand } from '../../dist/command/rollback.js'
import { dependencyServices } from '../support/services.js'

const execute = promisify(execFile)
const fixtureRoot = fileURLToPath(new URL('../../../../fixtures/node-runtime/', import.meta.url))
const require = createRequire(join(fixtureRoot, 'package.json'))

it('serves native addons, Wasm, generated Prisma, dynamic modules, fs and real service clients through a frozen project', async () => {
  const root = await mkdtemp(join(fixtureRoot, '.polyroute-npm-'))
  const outside = await mkdtemp(join(tmpdir(), 'polyroute-external-fs-'))
  const services = await dependencyServices()
  let runtime: StartedRuntime | undefined
  const diagnostics: string[] = []
  try {
    for (const path of ['lib', 'assets', 'native', 'templates', 'empty', 'data']) await mkdir(join(root, path))
    await writeFile(join(root, 'package.json'), '{"name":"npm-app","private":true,"type":"module"}')
    await writeFile(join(root, 'go.mod'), 'module example.com/npmapp\n\ngo 1.26.0\n')
    await writeFile(join(root, 'manifest.json'), '{"application":"resource"}')
    await writeFile(join(outside, 'value.txt'), 'outside-project')
    await writeFile(join(root, 'lib/lazy.mjs'), 'export const value = "computed-esm"')
    await writeFile(join(root, 'lib/lazy.cjs'), 'module.exports = "computed-cjs"')
    await writeFile(join(root, 'templates/message.txt'), 'resource-one')
    const nativeRequire = createRequire(require.resolve('@node-rs/xxhash'))
    const metadata = JSON.parse(await readFile(join(dirname(require.resolve('@node-rs/xxhash')), 'package.json'), 'utf8')) as { optionalDependencies: Record<string, string> }
    let addon: string | undefined
    for (const name of Object.keys(metadata.optionalDependencies)) {
      try { const path = nativeRequire.resolve(name); if (path.endsWith('.node')) { addon = path; break } } catch {}
    }
    expect(addon, 'The test must load an actual native platform binary').toBeDefined()
    await copyFile(addon!, join(root, 'native/hash.node'))
    await copyFile(require.resolve('sql.js/dist/sql-wasm.wasm'), join(root, 'assets/sql.wasm'))
    await writeFile(join(root, 'schema.prisma'), [
      'generator client {', ' provider = "prisma-client-js"', ' output = "./generated/client"', '}',
      'datasource db {', ' provider = "sqlite"', ' url = "file:./unused.db"', '}',
    ].join('\n'))
    await execute(process.execPath, [require.resolve('prisma/build/index.js'), 'generate', '--schema', join(root, 'schema.prisma')], { cwd: root, windowsHide: true, timeout: 120_000 })
    await writeFile(join(root, 'app.mjs'), [
      'import {createRequire} from "node:module"',
      'import {fileURLToPath} from "node:url"',
      'import {readFile,writeFile,readdir} from "node:fs/promises"',
      'import {join} from "node:path"',
      'import initSqlJs from "sql.js"',
      'import {createClient} from "redis"',
      'import nodemailer from "nodemailer"',
      'const require=createRequire(import.meta.url)',
      'export default async function(app,options) {',
      ' const {PrismaClient}=require("./generated/"+options.clientName)',
      ' const prisma=new PrismaClient({datasources:{db:{url:options.dbUrl}}})',
      ' const redis=createClient({url:options.redisUrl,RESP:2});redis.on("error",()=>{});await redis.connect()',
      ' const mail=nodemailer.createTransport({host:"127.0.0.1",port:options.smtpPort,secure:false,ignoreTLS:true})',
      ' app.addHook("onClose",async()=>{await prisma.$disconnect();await redis.quit();mail.close()})',
      ' app.get("/npm",async()=>{',
      '  const native=require("./native/"+options.addonName)',
      '  const packageNative=await import(options.nativePackage)',
      '  const esm=await import("./lib/"+options.lazyName+".mjs")',
      '  const cjs=require("./lib/"+options.lazyName+".cjs")',
      '  const SQL=await initSqlJs({locateFile:()=>fileURLToPath(new URL("./assets/"+options.wasmName,import.meta.url))})',
      '  const db=new SQL.Database();let wasm;try{wasm=db.exec("SELECT 42 AS value")[0].values[0][0]}finally{db.close()}',
      '  const rows=await prisma.$queryRawUnsafe("SELECT 42 AS value")',
      '  await writeFile(join(process.cwd(),"data","runtime.txt"),"runtime-write")',
      '  return {native:native.xxh64("polyroute").toString(),packageNative:packageNative.default.xxh64("polyroute").toString(),wasm,prisma:Number(rows[0].value),esm:esm.value,cjs,template:await readFile(new URL("./templates/"+options.templateName,import.meta.url),"utf8"),empty:await readdir(new URL("./empty/",import.meta.url)),external:await readFile(options.externalFile,"utf8"),cwd:process.cwd()}',
      ' })',
      ' app.get("/services",async()=>{await redis.set("polyroute","redis-value");const value=await redis.get("polyroute");const sent=await mail.sendMail({from:"sender@example.test",to:"receiver@example.test",subject:"Local compatibility test",text:"local-smtp-value"});return {redis:value,accepted:sent.accepted}})',
      '}',
    ].join('\n'))
    await writeFile(join(root, 'polyroute.config.json'), JSON.stringify({
      routing: { filesystem: false }, nodeSnapshot: { exclude: ['data'] },
      plugins: [{ name: 'application', module: './app.mjs', options: { clientName: 'client', nativePackage: '@node-rs/xxhash', addonName: 'hash.node', wasmName: 'sql.wasm', lazyName: 'lazy', templateName: 'message.txt', externalFile: join(outside, 'value.txt'), dbUrl: 'file:' + join(root, 'data/app.db').replaceAll('\\', '/'), redisUrl: services.redisUrl, smtpPort: services.smtpPort } }],
    }))
    const initial = await buildCommand(root, { onDiagnostic: message => diagnostics.push(message) })
    runtime = await runApplication(root, { port: 0 }, true, () => {}, message => diagnostics.push(message))
    const first = runtime.status()
    const request = async (path = '/npm') => {
      const response = await fetch('http://' + runtime!.status().publicAddress + path, { signal: AbortSignal.timeout(15000) })
      expect(response.status, await response.clone().text()).toBe(200)
      return response.json()
    }
    expect(await request()).toEqual({ native: '15978232189599371369', packageNative: '15978232189599371369', wasm: 42, prisma: 42, esm: 'computed-esm', cjs: 'computed-cjs', template: 'resource-one', empty: [], external: 'outside-project', cwd: root })
    expect(await readFile(join(root, 'data/runtime.txt'), 'utf8')).toBe('runtime-write')
    expect(await request('/services')).toEqual({ redis: 'redis-value', accepted: ['receiver@example.test'] })
    expect(services.commands).toEqual(expect.arrayContaining(['SET', 'GET']))
    expect(services.messages.join('\n')).toContain('local-smtp-value')
    await writeFile(join(root, 'templates/message.txt'), 'resource-two')
    await vi.waitFor(() => expect(runtime!.status().nodePid).not.toBe(first.nodePid), { timeout: 45000, interval: 100 })
    expect(runtime.status().gatewayPid).toBe(first.gatewayPid)
    expect((await request() as { template: string }).template).toBe('resource-two')
    await rollbackCommand(root, initial.generationId)
    expect((await request() as { template: string }).template).toBe('resource-one')
    await runtime.close(); runtime = undefined
    await vi.waitFor(() => expect(services.sockets.size).toBe(0), { timeout: 5000, interval: 50 })
  } catch (error) { throw new Error(diagnostics.join('\n') || 'npm compatibility integration failed', { cause: error }) }
  finally {
    await runtime?.close()
    await services.close()
    await Promise.all([root, outside].map(path => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })))
  }
}, 240_000)
