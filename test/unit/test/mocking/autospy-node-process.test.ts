import { cwd, env } from 'node:process'
import { expect, test, vi } from 'vitest'

vi.mock('node:process', { spy: true })

test('spies on node:process without crashing or polluting process.env', () => {
  cwd()
  expect(cwd).toHaveBeenCalledTimes(1)
  expect(Object.hasOwn(env, 'constructor')).toBe(false)
})
