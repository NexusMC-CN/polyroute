import { describe, expect, it } from 'vitest'
import * as core from '@nexusmc/polyroute-core'

describe('parseRouteDirectory', () => {
  it('maps a dynamic directory into a single URL parameter', () => {
    expect(core.parseRouteDirectory('users/[id]')).toEqual({
      path: '/users/:id',
      segments: [
        { kind: 'static', value: 'users' },
        { kind: 'param', name: 'id' },
      ],
    })
  })

  it('maps the route root without inventing an empty segment', () => {
    expect(core.parseRouteDirectory('')).toEqual({ path: '/', segments: [] })
  })

  it('preserves case and ordinary static segment characters', () => {
    expect(core.parseRouteDirectory('Users/café-v1.0')).toEqual({
      path: '/Users/café-v1.0',
      segments: [
        { kind: 'static', value: 'Users' },
        { kind: 'static', value: 'café-v1.0' },
      ],
    })
  })

  it.each([
    'users/[]', 'users/[id]/[id]', 'users/[...rest]', 'users/[[id]]',
    'users/[id?]', 'users/[id(\\d+)]', 'users/:id', 'users/*',
    '.', '..', 'users/../admin', '/users', 'C:/users', 'users\\[id]',
    'users/%2fadmin', 'users/%5Cadmin', 'users//admin', 'users/',
  ])('rejects unsupported route directory %j with its source', (directory) => {
    expect(() => core.parseRouteDirectory(directory)).toThrow(
      expect.objectContaining({ message: expect.stringContaining(JSON.stringify(directory)) }),
    )
  })
})
