export interface NodeSnapshotOptions {
  /** Project-relative glob patterns for mutable files that must not be frozen. */
  exclude?: readonly string[]
}

export function resolveNodeSnapshot(value: unknown): NodeSnapshotOptions {
  if (value === undefined) return { exclude: [] }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid nodeSnapshot configuration')
  const options = value as Record<string, unknown>
  if (Object.keys(options).some(key => key !== 'exclude')) throw new Error('Unexpected nodeSnapshot option')
  if (options.exclude === undefined) return { exclude: [] }
  if (!Array.isArray(options.exclude) || options.exclude.some(pattern => typeof pattern !== 'string' || !pattern.trim()
    || pattern.includes('\\') || pattern.startsWith('/') || pattern.includes(':') || /[\x00-\x1f]/.test(pattern)
    || pattern.split('/').some(segment => segment === '.' || segment === '..' || segment === ''))) {
    throw new Error('nodeSnapshot.exclude must contain project-relative forward-slash glob patterns')
  }
  return { exclude: [...new Set(options.exclude as string[])] }
}
