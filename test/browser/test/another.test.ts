import { expect, it, TestRunner } from 'vitest'

it('basic 3', async () => {
  expect(globalThis.window).toBeDefined()
})

it('no process', () => {
  expect(globalThis.process).toBeUndefined()
})

it('TestRunner.tracksConcurrentTask returns false in browser mode', async () => {
  expect(TestRunner.tracksConcurrentTask()).toBe(false)
  await Promise.resolve()
  expect(TestRunner.tracksConcurrentTask()).toBe(false)
})
