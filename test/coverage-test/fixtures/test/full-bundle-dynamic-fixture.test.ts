import { expect, test } from 'vitest'

test('sum', async () => {
  const { sum } = await import('../src/math')
  expect(sum(1, 2)).toBe(3)
})
