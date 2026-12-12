import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)

/** OS process counters; never substitute the workload driver's CPU counters. */
export async function sampleProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid process ID')
  if (process.platform === 'win32') {
    const command = `$sampledProcess = Get-Process -Id ${pid} -ErrorAction Stop; @{pid=$sampledProcess.Id;cpuMs=$sampledProcess.CPU*1000;rssBytes=$sampledProcess.WorkingSet64;peakRssBytes=$sampledProcess.PeakWorkingSet64} | ConvertTo-Json -Compress`
    // Windows PowerShell cold startup is expensive on shared CI workers.
    // Sampling runs outside the measured workload and has its own bounded budget.
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 30000 })
    return { ...JSON.parse(stdout), source: 'Get-Process' }
  }
  const { stdout } = await execute('ps', ['-p', String(pid), '-o', 'time=', '-o', 'rss='], { timeout: 10000 })
  const fields = stdout.trim().split(/\s+/)
  const time = fields[0].split(':').map(Number)
  let seconds = time.pop()
  if (time.length) seconds += time.pop() * 60
  if (time.length) seconds += time.pop() * 3600
  const rssBytes = Number(fields[1]) * 1024
  if (!Number.isFinite(seconds) || !Number.isFinite(rssBytes) || rssBytes < 1) throw new Error('Invalid ps counters')
  return { pid, cpuMs: seconds * 1000, rssBytes, peakRssBytes: null, source: 'ps' }
}
