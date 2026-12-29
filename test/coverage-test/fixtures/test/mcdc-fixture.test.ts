import { expect, test } from 'vitest'
import { canAccess } from '../src/mcdc'

test('cover all branches, but only one condition', () => {
  expect(canAccess({ owner: false }, false)).toBe(false)
  expect(canAccess({ owner: false }, true, false)).toBe(true)
  expect(canAccess({ owner: true }, false, true)).toBe(false)
})
