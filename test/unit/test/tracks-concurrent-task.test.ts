import { describe, expect, test, TestRunner } from 'vitest'

const tracksCurrentTask = Number(process.versions.node.split('.')[0]) >= 24

test('TestRunner.tracksConcurrentTask matches Node async context support', async () => {
  expect(TestRunner.tracksConcurrentTask()).toBe(tracksCurrentTask)
  await Promise.resolve()
  expect(TestRunner.tracksConcurrentTask()).toBe(tracksCurrentTask)
})

describe.concurrent('concurrent context tracking check', () => {
  test('first', async () => {
    expect(TestRunner.tracksConcurrentTask()).toBe(tracksCurrentTask)
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(TestRunner.tracksConcurrentTask()).toBe(tracksCurrentTask)
    if (tracksCurrentTask) {
      expect(TestRunner.getCurrentTest()?.name).toBe('first')
    }
  })

  test('second', async () => {
    expect(TestRunner.tracksConcurrentTask()).toBe(tracksCurrentTask)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(TestRunner.tracksConcurrentTask()).toBe(tracksCurrentTask)
    if (tracksCurrentTask) {
      expect(TestRunner.getCurrentTest()?.name).toBe('second')
    }
  })
})
