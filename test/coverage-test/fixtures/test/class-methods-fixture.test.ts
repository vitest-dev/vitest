import { expect, test } from 'vitest'
import { Counter } from '../src/class-methods'

test('increments', () => {
  const counter = new Counter()
  counter.increment()

  expect(counter.count).toBe(1)
})
