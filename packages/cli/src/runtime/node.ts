import { startRuntime } from '@nexusmc/polyroute-node'

const [manifestPath, expectedNodeArtifactId] = process.argv.slice(2)
const token = process.env.POLYROUTE_NODE_TOKEN
if (!manifestPath || !expectedNodeArtifactId || !token || !process.send) throw new Error('Invalid Node Runtime launch')
delete process.env.POLYROUTE_NODE_TOKEN

const { runtime, endpoint } = await startRuntime({ manifestPath, expectedNodeArtifactId, token })
const close = () => { void runtime.close().catch((error: unknown) => { console.error(error); process.exitCode = 1 }) }
process.once('disconnect', close)
process.once('SIGINT', close)
process.once('SIGTERM', close)
if (process.connected) process.send({ endpoint })
else close()
