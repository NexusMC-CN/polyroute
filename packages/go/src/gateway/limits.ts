export interface GatewayLimits {
  maxRequestBodyBytes?: number
  requestTimeoutMs?: number
}

export function resolveGatewayLimits(value: unknown = {}): Required<GatewayLimits> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Gateway limits must be an object')
  }
  const input = value as GatewayLimits
  const limits = {
    maxRequestBodyBytes: input.maxRequestBodyBytes === undefined ? 1048576 : input.maxRequestBodyBytes,
    requestTimeoutMs: input.requestTimeoutMs === undefined ? 30000 : input.requestTimeoutMs,
  }
  for (const [name, maximum] of [['maxRequestBodyBytes', 2147483647], ['requestTimeoutMs', 3600000]] as const) {
    const limit = limits[name]
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
      throw new Error(`Gateway ${name} must be an integer between 1 and ${maximum}`)
    }
  }
  return limits
}
