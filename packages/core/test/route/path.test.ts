import { describe, expect, it } from 'vitest'
import * as core from '@nexusmc-cn/polyroute-core'

describe('parseRouteDirectory', () => {
  it('maps an explicitly enabled final named catch-all without changing the URL wildcard', () => {
    expect(core.parseRouteDirectory('files/[...path]', { catchAll: true })).toEqual({
      path: '/files/*',
      segments: [{ kind: 'static', value: 'files' }, { kind: 'wildcard', name: 'path' }],
    })
    expect(core.parseRouteDirectory('[...path]', { catchAll: true }).path).toBe('/*')
    expect(core.parseRouteDirectory('users/[id]/[...path]', { catchAll: true }).path).toBe('/users/:id/*')
  })

  it.each(['files/[...path]/edit', 'files/[...path]/[...rest]', '[id]/[...id]', '[...bad-name]', '[[...path]]', '[...]'])(
    'rejects malformed or ambiguous catch-all %s', directory => {
      expect(() => core.parseRouteDirectory(directory, { catchAll: true })).toThrow(/Invalid route directory/)
    },
  )

  it('maps underscore directories only when routeParams is enabled', () => {
    expect(core.parseRouteDirectory('users/_id', { routeParams: true }).path).toBe('/users/:id')
    expect(core.parseRouteDirectory('users/_id').path).toBe('/users/_id')
    expect(core.parseRouteDirectory('users/[id]', { routeParams: true }).path).toBe('/users/:id')
  })

  it('rejects repeated names across the two directory parameter forms', () => {
    expect(() => core.parseRouteDirectory('users/_id/[id]', { routeParams: true })).toThrow(/duplicate parameter.*id/)
  })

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
