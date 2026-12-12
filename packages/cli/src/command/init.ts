import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const templates: Record<string, string> = {
  'polyroute.config.ts': "export default { namespace: 'my-app', host: '127.0.0.1', port: 3000 }\n",
  'src/routes/hello/route.ts': "export function GET(_request: unknown, reply: { send(value: unknown): void }) {\n  reply.send({ hello: 'world' })\n}\n",
  'src/routes/go-health/route.go': "package health\n\nimport \"net/http\"\n\nfunc GET(w http.ResponseWriter, _ *http.Request) {\n  _, _ = w.Write([]byte(\"ok\"))\n}\n",
  'src/routes/catalog/route_CatalogRoute.res': "type reply\n@send external send: (reply, string) => unit = \"send\"\n\nlet get = (_request, reply) => reply->send(\"catalog\")\n",
  'go.mod': 'module example.com/my-app\n\ngo 1.26\n',
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', rootDir: 'src', outDir: 'dist', strict: true }, include: ['src/**/*.ts'] }, null, 2) + '\n',
  'rescript.json': JSON.stringify({ name: 'my-app', sources: [{ dir: 'src', subdirs: true }], 'package-specs': { module: 'esmodule', 'in-source': true }, suffix: '.res.mjs' }, null, 2) + '\n',
}

export async function initCommand(projectRoot: string): Promise<void> {
  const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  const packageManifest = {
    name: 'my-app', private: true, type: 'module', engines: { node: '>=24' },
    scripts: { dev: 'polyroute dev', build: 'polyroute build', start: 'polyroute start', rollback: 'polyroute rollback' },
    dependencies: { '@nexusmc/polyroute': version, '@rescript/runtime': '12.3.1' },
    devDependencies: { typescript: '7.0.2', rescript: '12.3.1', '@types/node': '24.10.15' },
  }
  for (const [path, contents] of Object.entries({ ...templates, 'package.json': JSON.stringify(packageManifest, null, 2) + '\n' })) {
    const destination = join(projectRoot, path)
    await mkdir(dirname(destination), { recursive: true })
    try {
      await writeFile(destination, contents, { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}
