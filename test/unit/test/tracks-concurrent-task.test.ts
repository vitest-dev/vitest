import { expect, test, TestRunner } from 'vitest'

const tracksCurrentTask = Number(process.versions.node.split('.')[0]) >= 24

test('reports whether Vitest tracks the running task across async gaps', () => {
  expect(TestRunner.tracksConcurrentTask()).toBe(tracksCurrentTask)
})

test
  .runIf(tracksCurrentTask)
  .concurrent('keeps current test across await when tracked', async () => {
    await Promise.resolve()
    expect(TestRunner.tracksConcurrentTask()).toBe(true)
    expect(TestRunner.getCurrentTest()?.name).toBe('keeps current test across await when tracked')
  })
