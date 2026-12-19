import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const templates: Record<string, string> = {
  'polyroute.config.ts': "export default { namespace: 'my-app', host: '127.0.0.1', port: 3000 }\n",
  'src/routes/hello/route.ts': "export function GET(_request: unknown, reply: { send(value: unknown): void }) {\n  reply.send({ hello: 'world' })\n}\n",
  'src/routes/go-health/route.go': "package health\n\nimport \"net/http\"\n\nfunc GET(w http.ResponseWriter, _ *http.Request) {\n  _, _ = w.Write([]byte(\"ok\"))\n}\n",
  'src/routes/catalog/route_CatalogRoute.res': "type reply\n@send external send: (reply, string) => unit = \"send\"\n\nlet get = (_request, reply) => reply->send(\"catalog\")\n",
  'go.mod': 'module example.com/my-app\n\ngo 1.26.0\n\nrequire (\n\tgithub.com/Microsoft/go-winio v0.6.4\n\tgolang.org/x/sys v0.49.0 // indirect\n)\n',
  'go.sum': 'github.com/Microsoft/go-winio v0.6.4 h1:kJF2pamtYCWXf0xAT8sAkwKC0pMl2HYBrRPHAqyUc+g=\ngithub.com/Microsoft/go-winio v0.6.4/go.mod h1:1xl5JXG4ze/m74GH6Dc4Mwxfc3VL5siRVQjIAlHH07U=\ngolang.org/x/sys v0.49.0 h1:XbzkgYJHdqh/8m2Uu0W/dQv8nktxx4BFHp1M0gROTXA=\ngolang.org/x/sys v0.49.0/go.mod h1:hNLxWAXmnKAxqDtdwIYC4bM9oQPEecfsnNMuSxOs3og=\n',
  'internal/polyrouteipc/deps_windows.go': '//go:build windows\n\n// Retain generated Gateway dependencies for go mod tidy and go mod vendor.\npackage polyrouteipc\n\nimport (\n  _ "github.com/Microsoft/go-winio"\n  _ "golang.org/x/sys/windows"\n)\n',
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', rootDir: 'src', outDir: 'dist', strict: true }, include: ['src/**/*.ts'] }, null, 2) + '\n',
  'rescript.json': JSON.stringify({ name: 'my-app', sources: [{ dir: 'src', subdirs: true }], 'package-specs': { module: 'esmodule', 'in-source': true }, suffix: '.res.mjs' }, null, 2) + '\n',
}

export async function initCommand(projectRoot: string): Promise<void> {
  const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  const packageManifest = {
    name: 'my-app', private: true, type: 'module', engines: { node: '>=24' },
    scripts: { dev: 'polyroute dev', build: 'polyroute build', start: 'polyroute start', rollback: 'polyroute rollback' },
    dependencies: { '@nexusmc-cn/polyroute': version, '@rescript/runtime': '12.3.1' },
    devDependencies: { typescript: '7.0.2', rescript: '12.3.1', '@types/node': '24.10.15' },
  }
  let createdGoModule = false
  for (const [path, contents] of Object.entries({ ...templates, 'package.json': JSON.stringify(packageManifest, null, 2) + '\n' })) {
    if ((path === 'go.sum' || path === 'internal/polyrouteipc/deps_windows.go') && !createdGoModule) continue
    const destination = join(projectRoot, path)
    await mkdir(dirname(destination), { recursive: true })
    try {
      await writeFile(destination, contents, { flag: 'wx' })
      if (path === 'go.mod') createdGoModule = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}
