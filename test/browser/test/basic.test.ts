import { expect, it, TestRunner } from 'vitest'

it('basic', async () => {
  expect(globalThis.performance).toBeDefined()
})

it('basic 2', () => {
  expect(globalThis.window).toBeDefined()
})

it.each([
  ['x', true],
  ['y', false],
])('%s is x', (val, expectedResult) => {
  expect(val === 'x').toBe(expectedResult)
})

it('TestRunner.tracksConcurrentTask returns false in browser mode', async () => {
  expect(TestRunner.tracksConcurrentTask()).toBe(false)
  await Promise.resolve()
  expect(TestRunner.tracksConcurrentTask()).toBe(false)
})
