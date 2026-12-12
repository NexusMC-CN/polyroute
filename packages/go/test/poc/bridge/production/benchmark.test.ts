import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
it('samples the production modules with explicit admission, queue latency and error counts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'polyroute-ipc-samples-'))
  try {
    const root = fileURLToPath(new URL('../../../../../../', import.meta.url)), output = join(directory, 'report.json')
    await promisify(execFile)(process.execPath, ['scripts/bridge/production.mjs', '--output=' + output, '--duration-ms=50', '--warmup-ms=0', '--trials=1', '--concurrencies=1'], { cwd: root, windowsHide: true, timeout: 120000 })
    const report = JSON.parse(await readFile(output, 'utf8'))
    expect(report.isComplete).toBe(true); expect(report.rows).toHaveLength(6)
    expect(report.sourceCommit).toMatch(/^[0-9a-f]{40}$/)
    for (const row of report.rows) {
      expect(row.successes).toBeGreaterThan(0); expect(row.errors).toEqual({})
      expect(row.admission.peakCalls).toBeLessThanOrEqual(64)
      expect(row.admission.peakBytes).toBeLessThanOrEqual(7 * 1024 * 1024)
      expect(row.queueMs.p99).toBeGreaterThanOrEqual(0)
      expect(row.latencyMs.p99).toBeGreaterThan(0)
    }
    expect(report.rows.filter((row: any) => row.workload === 'mixed').every((row: any) => row.bySize.small.successes > 0 && row.bySize.large.successes > 0)).toBe(true)
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5 }) }
}, 120000)
