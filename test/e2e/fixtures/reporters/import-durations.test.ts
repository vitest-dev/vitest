// Keep imports in one chain so each parent's total time includes its child.
import { expect, test } from './import-durations-50ms'

test('works', async () => {
  expect(true).toBe(true)
})
