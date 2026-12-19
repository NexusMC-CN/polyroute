import { describe, expect, it } from 'vitest'
import * as core from '@nexusmc-cn/polyroute-core'

describe('deriveRouteId', () => {
  it('derives a stable id from namespace, language, and normalized source identity', () => {
    const forward = core.deriveRouteId({
      namespace: 'acme/store',
      language: 'typescript',
      sourceFile: 'src/routes/users/route.ts',
    })
    const windows = core.deriveRouteId({
      namespace: 'acme/store',
      language: 'typescript',
      sourceFile: 'src\\routes\\users\\route.ts',
    })

    expect(forward).toBe('route_d5009534a2188986')
    expect(windows).toBe('route_d5009534a2188986')
  })

  it('includes namespace and language in the source identity', () => {
    const sourceFile = 'src/routes/health/route.ts'
    const base = core.deriveRouteId({ namespace: 'acme/store', language: 'typescript', sourceFile })

    expect(core.deriveRouteId({ namespace: 'other/store', language: 'typescript', sourceFile })).not.toBe(base)
    expect(core.deriveRouteId({ namespace: 'acme/store', language: 'go', sourceFile })).not.toBe(base)
  })

  it('changes the default identity when the source file moves', () => {
    expect(core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile: 'src/routes/users/route.ts',
    })).not.toBe(core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile: 'src/routes/accounts/route.ts',
    }))
  })

  it('keeps an explicit id exactly as supplied', () => {
    expect(core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile: 'src/routes/users/route.ts',
      explicitId: 'user routes / v1:read',
    })).toBe('user routes / v1:read')
  })

  it('keeps an explicit id with Unicode scalar values', () => {
    const explicitId = '用户 🔎 / café'
    expect(core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript',
      sourceFile: 'src/routes/users/route.ts', explicitId,
    })).toBe(explicitId)
  })

  it.each(['\uD800', 'route\uDC00', '\uD800x\uDC00'])('rejects malformed Unicode in explicit and assigned ids %j', (id) => {
    const sourceFile = 'src/routes/users/route.ts'
    expect(() => core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile, explicitId: id,
    })).toThrow(/route id.*Unicode/i)
    expect(() => core.assertUniqueRouteIds([{ id, sourceFile, language: 'typescript' }])).toThrow(/route id.*Unicode/i)
  })

  it('validates source containment even when an explicit id is provided', () => {
    expect(() => core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile: '../outside/route.ts', explicitId: 'stable',
    })).toThrow(/source file/i)
  })

  it('rejects an empty namespace and an empty explicit id', () => {
    expect(() => core.deriveRouteId({
      namespace: '', language: 'typescript', sourceFile: 'src/routes/route.ts',
    })).toThrow(/namespace/i)
    expect(() => core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile: 'src/routes/route.ts', explicitId: '',
    })).toThrow(/route id/i)
  })

  it('rejects an empty id at collection validation', () => {
    expect(() => core.assertUniqueRouteIds([
      { id: '', sourceFile: 'src/routes/route.ts', language: 'typescript' },
    ])).toThrow(/route id/i)
  })

  it('retains at least 64 hash bits in the default route id', () => {
    expect(core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile: 'src/routes/users/route.ts',
    })).toMatch(/^route_[a-f0-9]{16,}$/)
  })

  it('rejects duplicate ids assigned to different source files in a complete set', () => {
    expect(() => core.assertUniqueRouteIds([
      { id: 'route_1234567890abcdef', sourceFile: 'src/routes/a/route.ts', language: 'typescript' },
      { id: 'route_1234567890abcdef', sourceFile: 'src/routes/b/route.ts', language: 'typescript' },
    ])).toThrow(/route_1234567890abcdef.*src\/routes\/a\/route\.ts.*src\/routes\/b\/route\.ts/)
  })

  it('allows one source identity to appear in multiple method entries', () => {
    expect(() => core.assertUniqueRouteIds([
      { id: 'health', sourceFile: 'src\\routes\\health\\route.ts', language: 'typescript' },
      { id: 'health', sourceFile: 'src/routes/health/route.ts', language: 'typescript' },
    ])).not.toThrow()
  })

  it.each(['rescript', 'go'] as const)('rejects reusing an id across languages (%s)', (language) => {
    expect(() => core.assertUniqueRouteIds([
      { id: 'shared', sourceFile: 'src/routes/health/route.ts', language: 'typescript' },
      { id: 'shared', sourceFile: 'src/routes/health/route.ts', language },
    ])).toThrow(/route id.*shared.*language.*typescript.*(?:rescript|go)/i)
  })

  it.each([
    '', '/src/routes/a/route.ts', 'C:\\src\\routes\\a\\route.ts',
    '..\\outside\\route.ts', 'src/../outside/route.ts', 'src//route.ts',
  ])('rejects invalid source identities %j', (sourceFile) => {
    expect(() => core.deriveRouteId({
      namespace: 'acme/store', language: 'typescript', sourceFile,
    })).toThrow(/source file/i)
  })
})
