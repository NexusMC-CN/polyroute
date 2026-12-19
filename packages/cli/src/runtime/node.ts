import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { startRuntime, updateRuntimeBridge, getRuntimeCatalog } from '@nexusmc-cn/polyroute-node'
import { freezeNodeRouteCatalog } from '@nexusmc-cn/polyroute-core'
import { parseIpcBridgeConnection } from '@nexusmc-cn/polyroute-shared'
import { loadPluginModules, validatePluginDescriptors } from '@nexusmc-cn/polyroute-plugin'

const [manifestPath, expectedNodeArtifactId, pluginsArgument] = process.argv.slice(2)
const token = process.env.POLYROUTE_NODE_TOKEN
if (!manifestPath || !expectedNodeArtifactId || !token || !process.send) throw new Error('Invalid Node Runtime launch')
delete process.env.POLYROUTE_NODE_TOKEN

const launchMessage = once(process, 'message')
process.send({ type: 'polyroute:boot' })
const [launch] = await launchMessage as [{ type?: string; bridge?: unknown; nodeInstanceId?: string; routeMode?: 'strict' | 'discover' }]
if (!launch || launch.type !== 'polyroute:launch') throw new Error('Invalid Node Runtime private launch message')
if (launch.routeMode !== 'strict' && launch.routeMode !== 'discover') throw new Error('Invalid Node Runtime route mode')
if(typeof launch.nodeInstanceId!=='string'||!/^[a-f0-9]{32}$/.test(launch.nodeInstanceId))throw new Error('Invalid Node Runtime instance identity')
const goBridge = launch.bridge === null ? undefined : parseIpcBridgeConnection(launch.bridge)

const generationRoot = dirname(manifestPath)
const pluginsPath = pluginsArgument ?? join(generationRoot, 'node', 'plugins.json')
const descriptors = validatePluginDescriptors(JSON.parse(await readFile(pluginsPath, 'utf8')))
const plugins = await loadPluginModules(descriptors, process.cwd(), generationRoot)
const catalogFile = await readFile(join(generationRoot, 'node/catalog.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error
})
const expectedCatalog = catalogFile ? freezeNodeRouteCatalog(JSON.parse(catalogFile)) : undefined
const { runtime, endpoint } = await startRuntime({ manifestPath, expectedNodeArtifactId, token, plugins, goBridge, expectedCatalog,
  routeMode: launch.routeMode, nodeInstanceId:launch.nodeInstanceId })
process.on('message', (message: unknown) => {
  const value = message as { type?: string; requestId?: string; bridge?: unknown } | null
  if (value?.type !== 'polyroute:bridge' || typeof value.requestId !== 'string') return
  void updateRuntimeBridge(runtime, value.bridge).then(
    () => process.send?.({ type: 'polyroute:bridge-updated', requestId: value.requestId, ok: true }),
    () => process.send?.({ type: 'polyroute:bridge-updated', requestId: value.requestId, ok: false }),
  )
})
const close = () => { void runtime.close().catch((error: unknown) => { console.error(error); process.exitCode = 1 }) }
process.once('disconnect', close)
process.once('SIGINT', close)
process.once('SIGTERM', close)
if (process.connected) process.send({ type: 'polyroute:ready', endpoint,
  nodeInstanceId:launch.nodeInstanceId,
  generationId: JSON.parse(await readFile(manifestPath, 'utf8')).generationId, nodeArtifactId: expectedNodeArtifactId,
  ...(launch.routeMode === 'discover' ? { catalog: getRuntimeCatalog(runtime) } : {}) })
else close()
