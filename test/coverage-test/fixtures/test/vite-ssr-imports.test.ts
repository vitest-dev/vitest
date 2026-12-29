import { expect, test } from 'vitest'
import { makeId, separator } from '../src/node-built-ins'

test('makeId', () => {
  expect(makeId()).toBeTypeOf('string')
})

test('separator', () => {
  expect(separator()).toBe('/')
})
