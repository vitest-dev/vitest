import { expect, test } from 'vitest'
import { getCity, getKey, getName, greet } from '../src/optional-chaining'

test('cover some of the optional chains', () => {
  // Only continues
  expect(getName({ name: 'John' })).toBe('John')

  // Short-circuits at neither, the second and the first link
  expect(getCity({ address: { city: 'London' } })).toBe('London')
  expect(getCity({})).toBe(undefined)
  expect(getCity()).toBe(undefined)

  // Continues and short-circuits
  expect(greet({ greet: () => 'Hello' })).toBe('Hello')
  expect(greet({})).toBe(undefined)

  // Only short-circuits
  expect(getKey(undefined, 'name')).toBe(undefined)
})
