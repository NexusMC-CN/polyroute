import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const main = new URL('../../templates/ingress/main.go', import.meta.url)
const lifecycle = new URL('../../templates/gateway/lifecycle.go', import.meta.url)

export async function identifyIngress(): Promise<string> {
  const env = { ...process.env, CGO_ENABLED: '0', GOTOOLCHAIN: 'local', GOFLAGS: '', GOWORK: 'off' }
  const [source, shutdown, target] = await Promise.all([readFile(main), readFile(lifecycle), exec('go', ['env', '-json', 'GOOS', 'GOARCH', 'GOVERSION', 'GOAMD64', 'GOARM', 'GOARM64', 'GOEXPERIMENT'], { env, windowsHide: true, timeout: 10000 })])
  return createHash('sha256').update(source).update(shutdown).update(target.stdout).digest('hex')
}

/** Compile framework-only ingress without importing or modifying an application module. */
export async function buildIngress(outputPath: string): Promise<{ executablePath: string; artifactId: string }> {
  const artifactId = await identifyIngress()
  const scratch = await mkdtemp(join(tmpdir(), 'polyroute-ingress-build-'))
  try {
    await Promise.all([writeFile(join(scratch, 'go.mod'), 'module polyroute.invalid/ingress\n\ngo 1.26.0\n'), writeFile(join(scratch, 'main.go'), await readFile(main)), writeFile(join(scratch, 'lifecycle.go'), await readFile(lifecycle))])
    await mkdir(dirname(outputPath), { recursive: true })
    await exec('go', ['build', '-trimpath', '-buildvcs=false', '-o', outputPath, '.'], { cwd: scratch, env: { ...process.env, CGO_ENABLED: '0', GOTOOLCHAIN: 'local', GOFLAGS: '', GOWORK: 'off' }, windowsHide: true, timeout: 120000 })
    if (await identifyIngress() !== artifactId) throw new Error('Ingress build inputs changed during compilation')
    return { executablePath: outputPath, artifactId }
  } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5 }) }
}
