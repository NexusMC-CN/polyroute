import { expect, it } from 'vitest'
import { deriveGenerationId } from '../../src/artifact/id.js'

it('keeps ingress implementations in distinct immutable generations', () => {
  const first = { gatewayArtifactId: 'go-a', nodeArtifactId: 'node-a', goRegistryId: 'registry-a', routes: [], ingressArtifactId: 'ingress-a' }
  const second = { ...first, ingressArtifactId: 'ingress-b' }
  expect(deriveGenerationId(first)).not.toBe(deriveGenerationId(second))
})
