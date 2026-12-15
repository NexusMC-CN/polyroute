import { parseLoopbackOrigin } from '../bridge/index.js'
import { parseNodeReadiness, readObject, type NodeReadiness } from '../protocol/index.js'

export interface NodeStartup extends NodeReadiness { type: 'polyroute:ready'; endpoint: string; catalog?: unknown }
export function parseNodeStartup(value: unknown): NodeStartup {
  const fields = readObject(value, 'Node startup')
  if (fields.type !== 'polyroute:ready' || Buffer.byteLength(JSON.stringify(fields)) > 1048576) throw new Error('Invalid or oversized Node startup message')
  for (const key of Object.keys(fields)) {
    if (!['type', 'generationId', 'nodeArtifactId', 'nodeInstanceId', 'endpoint', 'catalog'].includes(key)) throw new Error('Unexpected Node startup field: ' + key)
  }
  return { type: 'polyroute:ready', ...parseNodeReadiness(fields), endpoint: parseLoopbackOrigin(fields.endpoint),
    ...(Object.hasOwn(fields, 'catalog') ? { catalog: fields.catalog } : {}) }
}
