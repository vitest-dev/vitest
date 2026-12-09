import { expect, test } from 'vitest'
import { sum } from './src/sum'

test('imports a bundled module', () => {
  expect(sum(1, 2)).toBe(3)
})

test('runs in the browser', () => {
  expect(document.body).toBeInstanceOf(HTMLElement)
})
