import { expect, it } from 'vitest'
import * as core from '../../src/index.js'

it('owns stable registered Go identity by namespace, source and URL independently of registration order', () => {
  const source = 'example.com/app/internal/api#RegisterRoutes'
  const id = core.deriveRegisteredGoRouteId('app', source, '/users/:id')
  core.deriveRegisteredGoRouteId('app', source, '/unrelated')
  expect(core.deriveRegisteredGoRouteId('app', source, '/users/:id')).toBe(id)
  expect(core.deriveRegisteredGoRouteId('other', source, '/users/:id')).not.toBe(id)
  expect(core.deriveRegisteredGoRouteId('app', source, '/users')).not.toBe(id)
  expect(core.deriveRegisteredGoRouteId('app', source + 'Other', '/users/:id')).not.toBe(id)
  expect(() => core.deriveRegisteredGoRouteId('app', source, '/bad/*/tail')).toThrow()
})
