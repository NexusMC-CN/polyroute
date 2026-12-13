import { createHash } from 'node:crypto'
import type { RouteManifest, RuntimeRoute } from '../route/manifest.js'

/** Supply stable digests over canonical build inputs and the selected toolchain. */
export interface ArtifactIdentityInput {
  sourceDigest: string
  /** Digest of compiled output with self-referential identity fields omitted. */
  artifactDigest: string
  configDigest: string
  lockfileDigest: string
  toolchainVersion: string
}

export interface GatewayArtifactIdentityInput extends ArtifactIdentityInput {
  goRegistryId: string
}

export interface GoRegistryIdentityInput {
  /** Includes Go handler packages, their resources and relevant dependency sources. */
  sourceDigest: string
  /** Digest of the deterministic handler registrations. */
  registryDigest: string
  /** Covers Go route-specific settings and build constraints, independently of Gateway settings. */
  configDigest: string
  /** Covers locked dependencies relevant to the Go routes. */
  lockfileDigest: string
}

export interface GenerationIdentityInput extends Pick<
  RouteManifest, 'gatewayArtifactId' | 'nodeArtifactId' | 'goRegistryId'
> {
  routes: readonly RuntimeRoute[]
  ingressArtifactId?: string
}

function hashIdentity(kind: string, inputs: readonly unknown[]): string {
  const digest = createHash('sha256').update(JSON.stringify([kind, 1, inputs])).digest('hex')
  return kind + '_' + digest
}

function artifactInputs(input: ArtifactIdentityInput): string[] {
  return [input.sourceDigest, input.artifactDigest, input.configDigest, input.lockfileDigest, input.toolchainVersion]
}

export function deriveNodeArtifactId(input: ArtifactIdentityInput): string {
  return hashIdentity('node', artifactInputs(input))
}

export function deriveGoRegistryId(input: GoRegistryIdentityInput): string {
  return hashIdentity('go_registry', [input.sourceDigest, input.registryDigest, input.configDigest, input.lockfileDigest])
}

/**
 * The artifact digest covers the compiled Gateway with a fixed identity placeholder
 * (or equivalent identity-free build output). Link the computed ID into the final
 * executable. A digest of the final executable can be recorded separately for integrity.
 */
export function deriveGatewayArtifactId(input: GatewayArtifactIdentityInput): string {
  return hashIdentity('gateway', [...artifactInputs(input), input.goRegistryId])
}

function routeIdentity(route: RuntimeRoute): readonly string[] {
  const base = [route.id, route.path, route.method, route.source, route.language, route.runtime]
  if (route.runtime === 'go') return [...base, route.handlerKey]
  if (route.language === 'plugin') return [...base, route.pluginName]
  return [...base, route.entry, route.exportName]
}

export function deriveGenerationId(input: GenerationIdentityInput): string {
  const routeTable = input.routes.map((route) => JSON.stringify(routeIdentity(route))).sort()
  const inputs: unknown[] = [input.gatewayArtifactId, input.nodeArtifactId, input.goRegistryId, routeTable]
  if (input.ingressArtifactId !== undefined) inputs.push(input.ingressArtifactId)
  return hashIdentity('gen', inputs)
}
