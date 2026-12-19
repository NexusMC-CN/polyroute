import { describe, expect, it } from 'vitest'
import * as core from '@nexusmc-cn/polyroute-core'
import type { RouteBuildDescriptor, RuntimeRoute } from '@nexusmc-cn/polyroute-core'

const node: RuntimeRoute = {
  id: 'health', path: '/health', method: 'GET', source: 'src/health/route.ts',
  language: 'typescript', runtime: 'node', entry: 'node/health/route.mjs', exportName: 'GET',
}
const go: RuntimeRoute = {
  id: 'user', path: '/users/:id', method: 'GET', source: 'go/users/route.go',
  language: 'go', runtime: 'go', handlerKey: 'handler_1234',
}
const plugin: RuntimeRoute = {
  id: 'files', path: '/files/*', method: 'GET', source: 'polyroute.config.mjs',
  language: 'plugin', runtime: 'node', pluginName: 'files-plugin',
}
const manifest = {
  manifestVersion: 1,
  generationId: 'gen-a',
  gatewayArtifactId: 'gateway-a',
  nodeArtifactId: 'node-a',
  goRegistryId: 'go-a',
  routes: [node, go],
} as const

describe('RouteManifest', () => {
  it('round trips a named Go catch-all and keeps its capture name', () => {
    const input = { ...manifest, routes: [{ ...go, path: '/users/:id/*', catchAllParam: 'path' }] }
    expect(core.parseManifest(JSON.parse(JSON.stringify(input)))).toEqual(input)
  })

  it.each([
    { ...go, path: '/users/*', catchAllParam: 'bad-name' },
    { ...go, path: '/users/*', catchAllParam: 123 },
    { ...go, path: '/users/*', catchAllParam: '' },
    { ...go, path: '/users/:id/*', catchAllParam: 'id' },
    { ...go, catchAllParam: 'path' },
    { ...node, catchAllParam: 'path' },
  ])('rejects invalid or misplaced catch-all capture metadata %j', route => {
    expect(() => core.parseManifest({ ...manifest, routes: [route] })).toThrow(/catchAllParam|catch-all/)
  })

  it('round trips a plugin wildcard declaration without handler module fields', () => {
    const descriptor: RouteBuildDescriptor = plugin
    const input = { ...manifest, routes: [descriptor, go] }
    expect(core.parseManifest(JSON.parse(JSON.stringify(input)))).toEqual(input)
  })

  it.each([
    [{ ...plugin, runtime: 'go' }, /runtime/],
    [{ ...plugin, pluginName: '  ' }, /pluginName/],
    [{ ...plugin, pluginName: undefined }, /pluginName/],
    [{ ...plugin, entry: 'node/files.js' }, /entry/],
    [{ ...plugin, exportName: 'GET' }, /exportName/],
  ])('rejects an invalid plugin declaration (%j)', (route, error) => {
    expect(() => core.parseManifest({ ...manifest, routes: [route] })).toThrow(error)
  })

  it('checks plugin declarations against overlapping Go effective methods', () => {
    const head = { ...plugin, path: '/users/me', method: 'HEAD' }
    expect(() => core.parseManifest({ ...manifest, routes: [go, head] })).toThrow(/HEAD.*\/users\/me.*go\/users\/route\.go.*polyroute\.config\.mjs/)
  })

  it('round trips all runtime variants and keeps Go build metadata out of its runtime contract', () => {
    const { handlerKey, ...base } = go
    const goDescriptor: RouteBuildDescriptor = {
      ...base, handlerKey, importPath: 'example.com/app/generated/route_1234',
      packageName: 'users', goPackageKey: 'route_1234',
    }
    const rescript: RuntimeRoute = {
      ...node, id: 'health-rescript', method: 'POST', language: 'rescript',
      source: 'src/health/route.res', entry: 'node/health/route.res.mjs', exportName: 'post',
    }
    const input = { ...manifest, routes: [node, rescript, go] }
    const decoded = JSON.parse(JSON.stringify(input))
    expect(core.parseManifest(decoded)).toEqual(input)
    expect(core.routeManifestSchema).toMatchObject({ additionalProperties: false, required: Object.keys(manifest) })
    expect(() => core.parseManifest({ ...manifest, routes: [goDescriptor] })).toThrow(/importPath/)
  })

  it('accepts an empty routing table', () => {
    expect(core.parseManifest({ ...manifest, routes: [] })).toMatchObject({ manifestVersion: 1, generationId: 'gen-a' })
  })

  it('reports an incompatible version before inspecting other fields', () => {
    expect(() => core.parseManifest({ manifestVersion: 99 })).toThrow(/manifestVersion/)
  })

  it('round trips a Unicode route id reused by another method of the same path', () => {
    const route = { ...node, id: '用户 🔎 / café' }
    const input = { ...manifest, routes: [route, { ...route, method: 'POST' }] }
    expect(core.parseManifest(JSON.parse(JSON.stringify(input)))).toEqual(input)
  })

  it('rejects multiple paths from the same source with an identical id and method', () => {
    const routes = [node, { ...node, path: '/other' }]
    expect(() => core.parseManifest({ ...manifest, routes }))
      .toThrow(/route id.*health.*path.*\/health.*\/other/i)
  })

  it.each([
    ['another language', { ...node, method: 'POST' as const, language: 'rescript' as const }],
    ['another language', { ...go, id: node.id, path: node.path, method: 'POST' as const }],
    ['another source', { ...node, method: 'POST' as const, source: 'src/other/route.ts' }],
  ])('rejects reusing one route id across %s', (_description, secondRoute) => {
    expect(() => core.parseManifest({ ...manifest, routes: [node, secondRoute] }))
      .toThrow(/route id.*health/i)
  })

  it.each([
    [{ ...manifest, gatewayArtifactId: undefined }, /gatewayArtifactId/],
    [{ ...manifest, extra: true }, /extra/],
    [{ ...manifest, routes: [{ ...node, runtime: 'go' }] }, /runtime/],
    [{ ...manifest, routes: [{ ...node, exportName: undefined }] }, /exportName/],
    [{ ...manifest, routes: [{ ...node, entry: '../elsewhere.mjs' }] }, /entry/],
    [{ ...manifest, routes: [{ ...node, entry: 'C:elsewhere.mjs' }] }, /entry/],
    [{ ...manifest, routes: [{ ...node, entry: 'node\\route.mjs' }] }, /entry/],
    [{ ...manifest, routes: [{ ...node, entry: 'node/route.ts' }] }, /entry/],
    [{ ...manifest, routes: [{ ...go, handlerKey: '../escape' }] }, /handlerKey/],
    [{ ...manifest, routes: [{ ...go, artifactPath: 'go/route.so' }] }, /artifactPath/],
    [{ ...manifest, routes: [{ ...go, path: '/users/*' }] }, /path/],
    [{ ...manifest, routes: [{ ...go, method: 'get' }] }, /method/],
    [{ ...manifest, routes: [{ ...go, method: 'CONNECT' }] }, /method/],
    [{ ...manifest, routes: [{ ...node, method: 'TRACE' }] }, /method/],
    [{ ...manifest, routes: [{ ...go, id: '\uD800' }] }, /\.id/],
    [{ ...manifest, routes: [{ ...node, id: '\uDC00route' }] }, /\.id/],
    [{ ...manifest, routes: [{ ...go, source: '../outside' }] }, /source/],
    [{ ...manifest, routes: [go, { ...go, path: '/users/:name' }] }, /collision/i],
    [{ ...manifest, routes: [go, { ...go, source: 'go/user.go', path: '/other' }] }, /collision/i],
  ])('rejects an invalid manifest (%j)', (input, error) => {
    expect(() => core.parseManifest(input)).toThrow(error)
  })

  it('checks the gateway artifact and registry identities independently', () => {
    expect(core.parseManifest(manifest, { gatewayArtifactId: 'gateway-a', goRegistryId: 'go-a' })).toEqual(manifest)
    expect(() => core.parseManifest(manifest, { gatewayArtifactId: 'gateway-b' })).toThrow(/gatewayArtifactId/)
    expect(() => core.parseManifest(manifest, { goRegistryId: 'go-b' })).toThrow(/goRegistryId/)
  })
})

const artifactInputs = {
  sourceDigest: 'sources-a',
  artifactDigest: 'output-a',
  configDigest: 'config-a',
  lockfileDigest: 'dependencies-a',
  toolchainVersion: 'compiler-a',
}
const registryInputs = {
  sourceDigest: 'go-sources-a', registryDigest: 'registrations-a',
  configDigest: 'go-route-settings-a', lockfileDigest: 'go-deps-a',
}

function deriveBuild(nodeInputs = artifactInputs, goInputs = registryInputs, gatewayInputs = artifactInputs) {
  const goRegistryId = core.deriveGoRegistryId(goInputs)
  const gatewayArtifactId = core.deriveGatewayArtifactId({ ...gatewayInputs, goRegistryId })
  const nodeArtifactId = core.deriveNodeArtifactId(nodeInputs)
  const ids = { goRegistryId, gatewayArtifactId, nodeArtifactId }
  return { ...ids, generationId: core.deriveGenerationId({ ...ids, routes: [node, go] }) }
}

describe('build identities', () => {
  it('uses all named inputs regardless of key insertion order', () => {
    const reversed = Object.fromEntries(Object.entries(artifactInputs).reverse()) as typeof artifactInputs
    expect(deriveBuild(reversed, registryInputs, reversed)).toEqual(deriveBuild())
    for (const key of Object.keys(artifactInputs) as (keyof typeof artifactInputs)[]) {
      const change = { ...artifactInputs, [key]: 'changed' }
      expect(core.deriveNodeArtifactId(change)).not.toBe(core.deriveNodeArtifactId(artifactInputs))
      expect(core.deriveGatewayArtifactId({ ...change, goRegistryId: 'registry' }))
        .not.toBe(core.deriveGatewayArtifactId({ ...artifactInputs, goRegistryId: 'registry' }))
    }
  })

  it('changes only the Node artifact and generation when Node sources change', () => {
    const baseline = deriveBuild()
    const changed = deriveBuild({ ...artifactInputs, sourceDigest: 'node-source-b' })
    expect(changed).toMatchObject({
      goRegistryId: baseline.goRegistryId, gatewayArtifactId: baseline.gatewayArtifactId,
    })
    expect(changed.nodeArtifactId).not.toBe(baseline.nodeArtifactId)
    expect(changed.generationId).not.toBe(baseline.generationId)
  })

  it('changes the Go registry and Gateway artifact when Go handler sources change', () => {
    const baseline = deriveBuild()
    const changed = deriveBuild(artifactInputs, { ...registryInputs, sourceDigest: 'go-source-b' })
    expect(changed.goRegistryId).not.toBe(baseline.goRegistryId)
    expect(changed.gatewayArtifactId).not.toBe(baseline.gatewayArtifactId)
    expect(changed.nodeArtifactId).toBe(baseline.nodeArtifactId)
    expect(changed.generationId).not.toBe(baseline.generationId)
  })

  it.each(['registryDigest', 'configDigest', 'lockfileDigest'] as const)('includes %s in the Go registry ID', (key) => {
    expect(core.deriveGoRegistryId({ ...registryInputs, [key]: 'changed' }))
      .not.toBe(core.deriveGoRegistryId(registryInputs))
  })

  it('keeps the registry identity across Gateway-only toolchain changes', () => {
    const baseline = deriveBuild()
    const changed = deriveBuild(artifactInputs, registryInputs, { ...artifactInputs, toolchainVersion: 'go-b' })
    expect(changed.goRegistryId).toBe(baseline.goRegistryId)
    expect(changed.gatewayArtifactId).not.toBe(baseline.gatewayArtifactId)
    expect(changed.generationId).not.toBe(baseline.generationId)
  })

  it('tracks route contracts but disregards route and object key ordering', () => {
    const { generationId: expected, ...ids } = deriveBuild()
    const reversed = Object.fromEntries(Object.entries(go).reverse()) as RuntimeRoute
    expect(core.deriveGenerationId({ ...ids, routes: [reversed, node] })).toBe(expected)
    expect(core.deriveGenerationId({ ...ids, routes: [go, { ...node, method: 'HEAD' }] })).not.toBe(expected)
  })

  it('includes a route declaration’s plugin association in the generation ID', () => {
    const ids = deriveBuild()
    expect(core.deriveGenerationId({ ...ids, routes: [plugin] }))
      .not.toBe(core.deriveGenerationId({ ...ids, routes: [{ ...plugin, pluginName: 'other-plugin' }] }))
  })
})
