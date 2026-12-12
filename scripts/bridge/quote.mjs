import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomInt } from 'node:crypto'
import { prepareFixture } from '../../packages/go/test/poc/bridge/support.ts'
import { createAdmission, measureWorkload } from './metrics.mjs'
import { sampleProcess } from './process.mjs'
import { environment } from './environment.mjs'

/** Example application representations, not Bridge codecs. */
export function quoteCodecs(schema, attachmentBytes) {
  if (!Number.isSafeInteger(attachmentBytes) || attachmentBytes < 0 || attachmentBytes > 65536) throw new Error('Invalid quote attachment size')
  const input = { accountId: '9223372036854775807', quantity: 2, attachment: Array(attachmentBytes).fill(7) }
  const Request = schema.lookupType('bridgepoc.QuoteRequest'), Response = schema.lookupType('bridgepoc.QuoteResponse')
  const codecs = [
    { name: 'quote-json', operation: 'pricing.json', input, encode: () => Buffer.from(JSON.stringify(input)),
      decode: bytes => JSON.parse(Buffer.from(bytes).toString('utf8')), decodeResponse: bytes => JSON.parse(Buffer.from(bytes).toString('utf8')),
      encodeResponse: value => Buffer.from(JSON.stringify(value)) },
    { name: 'quote-protobuf', operation: 'pricing.quote', input, encode: () => Request.encode(Request.fromObject(input)).finish(),
      decode: bytes => Request.toObject(Request.decode(bytes), { longs: String, bytes: Array }),
      decodeResponse: bytes => Response.toObject(Response.decode(bytes), { longs: String, bytes: Array }),
      encodeResponse: value => Response.encode(Response.fromObject(value)).finish() },
  ]
  return codecs.map(codec => ({ ...codec, requestBytes: codec.encode().length,
    responseBytes: codec.encodeResponse({ accountId: input.accountId, totalMinor: '250', attachment: input.attachment }).length }))
}

function codecCost(codec, durationMs = 1000) {
  const encoded = codec.encode(), result = {}
  for (const name of ['encode', 'decode']) {
    let count = 0
    const cpu = process.cpuUsage(), start = performance.now()
    while (performance.now() - start < durationMs) {
      if (name === 'encode') { if (codec.encode().length !== codec.requestBytes) throw new Error('Codec encode mismatch') }
      else if (codec.decode(encoded).accountId !== '9223372036854775807') throw new Error('Codec int64 mismatch')
      count++
    }
    const elapsedMs = performance.now() - start, used = process.cpuUsage(cpu)
    result[name] = { count, elapsedMs, operationsPerSecond: count * 1000 / elapsedMs, averageMs: elapsedMs / count, cpuMs: (used.user + used.system) / 1000 }
  }
  return result
}

async function main() {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const flags = Object.fromEntries(process.argv.slice(2).map(value => value.replace(/^--/, '').split('=')))
  const smoke = Object.hasOwn(flags, 'smoke')
  const settings = { sizes: smoke ? [256] : [256, 65536], concurrency: smoke ? [1] : [1, 16], trials: smoke ? 1 : 3,
    warmupMs: smoke ? 100 : 3000, durationMs: smoke ? 300 : 10000 }
  const output = resolve(root, flags.output || '.codex/bridge-quote.json')
  await mkdir(dirname(output), { recursive: true })
  const fixture = await prepareFixture()
  const report = { ...await environment(root), settings, notes: [
    'Same int64 account, quantity*125 calculation and attachment values. JSON numeric byte arrays and Protobuf bytes have different representation sizes.',
    'Go adapters share quoteResult. Client encode/decode, Bridge validation and IPC are inside end-to-end latency.',
    'Codec-only numbers are Node application encode/decode, excluding IPC and Bridge JSON validation. Go codec cost is included only in end-to-end.',
    'Equal FIFO admission=min(64,floor(8MiB/(max encoded request bytes+4120))) for both representations at each attachment size.',
    'RSS caveats match the main echo report: Node process reused, Go process fresh per row; no isolated incremental memory claim.'
  ], rows: [], codecs: [] }
  try {
    const connect = (await import(pathToFileURL(await fixture.compileBridge()).href)).connectBridge
    const protobuf = createRequire(join(fixture.directory, 'package.json'))('protobufjs')
    const schema = protobuf.loadSync(join(fixture.directory, 'src/schema/quote.proto'))
    report.dependencies = JSON.parse(await readFile(join(fixture.directory, 'package.json'), 'utf8'))
    const jobs = []
    for (const attachmentBytes of settings.sizes) for (const concurrency of settings.concurrency) for (let trial = 1; trial <= settings.trials; trial++)
      for (const name of ['quote-json', 'quote-protobuf']) jobs.push({ attachmentBytes, concurrency, trial, name })
    for (let i = jobs.length - 1; i > 0; i--) { const j = randomInt(i + 1); [jobs[i], jobs[j]] = [jobs[j], jobs[i]] }
    report.order = jobs
    for (const job of jobs) {
      const codecs = quoteCodecs(schema, job.attachmentBytes), codec = codecs.find(item => item.name === job.name)
      const limit = Math.min(64, Math.floor(8 * 1024 * 1024 / (Math.max(...codecs.map(item => item.requestBytes)) + 4120)))
      const admit = createAdmission(limit), server = await fixture.start()
      const client = await connect(server.connection)
      let before, after, cpuBefore, cpuAfter, queues
      const result = await measureWorkload({ ...settings, concurrency: job.concurrency,
        call: () => admit(async () => {
          const value = codec.name === 'quote-json' ? await client.callJson(codec.operation, codec.input)
            : codec.decodeResponse(await client.callBytes(codec.operation, codec.encode()))
          if (value.accountId !== codec.input.accountId || value.totalMinor !== '250' || value.attachment?.length !== job.attachmentBytes
            || job.attachmentBytes && (value.attachment[0] !== 7 || value.attachment.at(-1) !== 7)) throw new Error('Quote business mismatch')
        }),
        async beforeMeasure() { before = await client.callJson('service.stats', {}); cpuBefore = await sampleProcess(server.child.pid) },
        async afterMeasure() { cpuAfter = await sampleProcess(server.child.pid); after = await client.callJson('service.stats', {}); queues = await client.callJson('bridge.stats', {}) },
        async close() { await client.close(); await server.stop() },
      })
      report.rows.push({ ...job, admittedConcurrency: limit, requestBytes: codec.requestBytes, responseBytes: codec.responseBytes, ...result,
        goCpuMs: cpuAfter.cpuMs - cpuBefore.cpuMs, goRssBytes: cpuAfter.rssBytes, goLifetimePeakRssBytes: cpuAfter.peakRssBytes,
        goAllocatedBytes: after.totalAlloc - before.totalAlloc, goAllocations: after.mallocs - before.mallocs, goCollections: after.numGC - before.numGC, queues })
      await writeFile(output, JSON.stringify(report, null, 2) + '\n')
      console.log(JSON.stringify({ progress: report.rows.length + '/' + jobs.length, ...job, successPerSecond: Math.round(result.successPerSecond), errors: result.errors }))
    }
    for (const attachmentBytes of settings.sizes) for (const codec of quoteCodecs(schema, attachmentBytes))
      report.codecs.push({ attachmentBytes, name: codec.name, requestBytes: codec.requestBytes, responseBytes: codec.responseBytes, ...codecCost(codec, smoke ? 50 : 1000) })
    report.isComplete = true; report.completedAt = new Date().toISOString()
    await writeFile(output, JSON.stringify(report, null, 2) + '\n')
    console.log('Saved quote report: ' + output)
  } finally { await fixture.close() }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
