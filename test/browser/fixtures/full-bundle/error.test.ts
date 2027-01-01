import { expect, test } from 'vitest'
import { sum } from './src/sum'

test('fails', () => {
  expect(sum(1, 1)).toBe(3)
})
