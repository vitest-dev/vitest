// @vitest-environment @vitest-test/scoped-env

import { expect, test } from 'vitest'

test('scoped package environment is resolved correctly', () => {
  expect(expect.getState().environment).toBe('@vitest-test/scoped-env')
  expect((globalThis as any).testEnvironment).toBe('@vitest-test/scoped-env')
})
