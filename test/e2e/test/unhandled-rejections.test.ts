import type { RunVitestConfig } from '#test-utils'
import { describe, expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests } from '#test-utils'

describe('dangerouslyIgnoreUnhandledErrors', () => {
  test('{ dangerouslyIgnoreUnhandledErrors: true }', async () => {
    const { stderr, exitCode } = await runUnhandledTest({
      dangerouslyIgnoreUnhandledErrors: true,
    })

    expect(exitCode).toBe(0)
    expect(stderr).toMatch('Vitest caught 1 unhandled error during the test run')
    expect(stderr).toMatch('Error: intentional unhandled error')
  })

  test('{ dangerouslyIgnoreUnhandledErrors: true } without reporter', async () => {
    const { exitCode } = await runUnhandledTest({
      dangerouslyIgnoreUnhandledErrors: true,
      reporters: [{ onInit: () => {} }],
    })

    expect(exitCode).toBe(0)
  })

  test('{ dangerouslyIgnoreUnhandledErrors: false }', async () => {
    const { stderr, exitCode } = await runUnhandledTest({
      dangerouslyIgnoreUnhandledErrors: false,
    })

    expect(exitCode).toBe(1)
    expect(stderr).toMatch('Vitest caught 1 unhandled error during the test run')
    expect(stderr).toMatch('Error: intentional unhandled error')
  })

  function runUnhandledTest(config: RunVitestConfig) {
    return runInlineTests(
      {
        'throw-errors.test.js': /* js */ `
        import { test } from "vitest"

        test("Some test", () => {
          //
        })

        new Promise((_, reject) => reject(new Error("intentional unhandled error")))
      `,
      },
      config,
      { fails: true },
    )
  }
})

test('unhandled rejections of main thread are reported even when no reporter is used', async () => {
  const { stderr, exitCode } = await runInlineTests(
    {
      'setup-unhandled-rejections.js': /* ts */ `
      export function setup() {
        void new Promise((_, reject) => reject(new Error('intentional unhandled rejection')))
      }
    `,
      'example.test.js': '', // won't run
    },
    {
      config: false,
      globalSetup: ['setup-unhandled-rejections.js'],
      reporters: [{ onInit: () => {} }],
    },
    { fails: true },
  )

  expect(exitCode).toBe(1)
  expect(stderr).toContain('Unhandled Rejection')
  expect(stderr).toContain('Error: intentional unhandled rejection')
  expect(stderr).toContain('setup-unhandled-rejections.js:3:48')
})

describe('stack trace of unhandled errors', () => {
  function stabilizeStderr(stderr: string) {
    // the test an unhandled error names depends on the Node version, see current-test-context.test.ts
    const stable = stderr
      .replace(/^The last test to run before this error was .*\n(- .*\n){2}/gm, '')
      .replace(/^This error was thrown by the test .*\n/gm, '')
    // rollup's source map points at the parenthesis of an imported function call
    return rolldownVersion ? stable : stable.replace('basic.test.js:5:29', 'basic.test.js:5:18')
  }

  test('hides internal frames of an unhandled rejection', async () => {
    const { stderr } = await runInlineTests(
      {
        'helper.js': `export function createError() {
  return new Error('intentional unhandled rejection')
}`,
        'basic.test.js': `import { test } from 'vitest'
import { createError } from './helper.js'

test('rejects', async () => {
  Promise.reject(createError())
  await new Promise((resolve) => setTimeout(resolve, 10))
})`,
      },
      {},
      { fails: true },
    )

    expect(stabilizeStderr(stderr)).toMatchInlineSnapshot(`
      "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

      Vitest caught 1 unhandled error during the test run.
      This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.

      ⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯
      Error: intentional unhandled rejection
       ❯ createError helper.js:2:10
            1| export function createError() {
            2|   return new Error('intentional unhandled rejection')
             |          ^
            3| }
       ❯ basic.test.js:5:18

      This error originated in "basic.test.js" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.
      ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯

      "
    `)
  })

  test('hides internal frames of an uncaught exception', async () => {
    const { stderr } = await runInlineTests(
      {
        'basic.test.js': `import { test } from 'vitest'

test('throws', async () => {
  setTimeout(() => {
    throw new Error('intentional uncaught exception')
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
})`,
      },
      {},
      { fails: true },
    )

    expect(stabilizeStderr(stderr)).toMatchInlineSnapshot(`
      "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

      Vitest caught 1 unhandled error during the test run.
      This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.

      ⎯⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯⎯
      Error: intentional uncaught exception
       ❯ Timeout._onTimeout basic.test.js:5:11
            3| test('throws', async () => {
            4|   setTimeout(() => {
            5|     throw new Error('intentional uncaught exception')
             |           ^
            6|   })
            7|   await new Promise((resolve) => setTimeout(resolve, 10))

      This error originated in "basic.test.js" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.
      ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯

      "
    `)
  })

  test('hides internal frames of an error cause', async () => {
    const { stderr } = await runInlineTests(
      {
        'basic.test.js': `import { test } from 'vitest'

test('rejects', async () => {
  Promise.reject(new Error('outer', { cause: new Error('inner') }))
  await new Promise((resolve) => setTimeout(resolve, 10))
})`,
      },
      {},
      { fails: true },
    )

    expect(stabilizeStderr(stderr)).toMatchInlineSnapshot(`
      "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

      Vitest caught 1 unhandled error during the test run.
      This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.

      ⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯
      Error: outer
       ❯ basic.test.js:4:18
            2|
            3| test('rejects', async () => {
            4|   Promise.reject(new Error('outer', { cause: new Error('inner') }))
             |                  ^
            5|   await new Promise((resolve) => setTimeout(resolve, 10))
            6| })

      This error originated in "basic.test.js" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.
      Caused by: Error: inner
       ❯ basic.test.js:4:46

      ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯

      "
    `)
  })

  test('prints internal frames if there are no other frames', async () => {
    const { stderr } = await runInlineTests(
      {
        'basic.test.js': `import { resolve as resolvePath } from 'node:path'
import { test } from 'vitest'

test('rejects', async () => {
  const error = new Error('intentional internal error')
  const file = resolvePath(import.meta.dirname, 'node_modules/vitest/dist/index.js')
  error.stack = \`Error: \${error.message}\\n    at internal (\${file}:1:2)\`
  Promise.reject(error)
  await new Promise((resolve) => setTimeout(resolve, 10))
})`,
      },
      {},
      { fails: true },
    )

    expect(stabilizeStderr(stderr)).toMatchInlineSnapshot(`
      "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

      Vitest caught 1 unhandled error during the test run.
      This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.

      ⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯
      Error: intentional internal error
       ❯ internal node_modules/vitest/dist/index.js:1:2

      This error originated in "basic.test.js" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.
      ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯

      "
    `)
  })
})
