import { describe, expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

// `testNamePattern` matches against the task's `fullTestName`, i.e. the suite
// chain and the test name joined with ` > ` (the same string shown in reporters).
// Before Vitest 4 the segments were joined with a single space, mirroring Jest.
const files = {
  'a.test.js': `
    import { describe, test } from 'vitest'
    describe('group', () => {
      test('matches', () => {})
    })
    test('group matches', () => {})
  `,
}

test('testNamePattern matches the " > "-joined full name', async () => {
  const { buildTree, stderr } = await runInlineTests(files, {
    testNamePattern: 'group > matches',
  })

  expect(stderr).toBe('')
  expect(buildTree((t) => t.result().state)).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "group": {
          "matches": "passed",
        },
        "group matches": "skipped",
      },
    }
  `)
})

test('testNamePattern no longer matches the space-joined chain across suites', async () => {
  const { buildTree, stderr } = await runInlineTests(files, {
    testNamePattern: 'group matches',
  })

  expect(stderr).toBe('')
  expect(buildTree((t) => t.result().state)).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "group": {
          "matches": "skipped",
        },
        "group matches": "passed",
      },
    }
  `)
})

describe('when no test matches testNamePattern', () => {
  const similarFiles = {
    'math.test.js': `
      import { describe, test } from 'vitest'
      describe('math', () => {
        test('adds numbers', () => {})
        test('subtracts numbers', () => {})
        test('rounds (up)', () => {})
      })
    `,
    'user.test.js': `
      import { test } from 'vitest'
      test('creates a user', () => {})
      test.skip('removes a user', () => {})
    `,
  }

  test.for([
    ['typo', 'adds nubmers'],
    ['different case', 'Creates A User'],
    ['names joined with a space', 'math adds'],
    ['unescaped special characters', 'rounds (up)'],
    ['nothing similar', 'does-not-exist'],
  ])('fails and suggests similar names: %s', async ([, testNamePattern], { expect }) => {
    const { stderr, exitCode } = await runInlineTests(similarFiles, { testNamePattern })

    expect(exitCode).toBe(1)
    expect(stderr).toMatchSnapshot()
  })

  test('fails with preParse', async () => {
    const { stderr, exitCode } = await runInlineTests(similarFiles, {
      preParse: true,
      testNamePattern: 'adds nubmers',
    })

    expect(exitCode).toBe(1)
    expect(stderr).toMatchInlineSnapshot(`
      "No tests matched the name pattern /adds nubmers/ (5 tests in 2 files), exiting with code 1

      Did you mean:
        math > adds numbers

      "
    `)
  })

  test('passes with passWithNoTests', async () => {
    const { stdout, exitCode } = await runInlineTests(similarFiles, {
      passWithNoTests: true,
      testNamePattern: 'does-not-exist',
    })

    expect(exitCode).toBe(0)
    expect(getMessage(stdout)).toMatchInlineSnapshot(
      `"No tests matched the name pattern /does-not-exist/ (5 tests in 2 files), exiting with code 0"`,
    )
  })

  test('passes with shard', async () => {
    const { stdout, exitCode } = await runInlineTests(similarFiles, {
      shard: '1/2',
      testNamePattern: 'does-not-exist',
    })

    expect(exitCode).toBe(0)
    expect(getMessage(stdout)).toMatchInlineSnapshot(
      `"No tests matched the name pattern /does-not-exist/ (2 tests in 1 file) in shard 1/2"`,
    )
  })

  test('passes if the only matching test is skipped', async () => {
    const { stderr, exitCode } = await runInlineTests(similarFiles, {
      testNamePattern: 'removes a user',
    })

    expect(exitCode).toBe(0)
    expect(stderr).toBe('')
  })

  test('does not hide a file error', async () => {
    const { stderr, exitCode } = await runInlineTests(
      { ...similarFiles, 'broken.test.js': `throw new Error('broken')` },
      { testNamePattern: 'does-not-exist' },
    )

    expect(exitCode).toBe(1)
    expect(stderr).toMatchInlineSnapshot(`
      "
      ⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

       FAIL  broken.test.js [ broken.test.js ]
      Error: broken
       ❯ broken.test.js:1:7
            1| throw new Error('broken')
             |       ^

      ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

      "
    `)
  })

  test('json reporter reports a failed run', async () => {
    const { stdout } = await runInlineTests(similarFiles, {
      reporters: [['json', { stdout: true }]],
      testNamePattern: 'does-not-exist',
    })

    expect(JSON.parse(stdout)).toMatchObject({ success: false, numFailedTests: 0 })
  })

  test('watch mode suggests names and accepts the full name', async () => {
    const { vitest } = await runInlineTests(similarFiles, {
      watch: true,
      testNamePattern: 'adds nubmers',
    })

    await vitest.waitForStdout('No tests matched the name pattern /adds nubmers/')
    await vitest.waitForStdout('Waiting for file changes')
    vitest.write('t')
    await vitest.waitForStdout('Input test name pattern')
    vitest.write('math > adds numbers\n')
    await vitest.waitForStdout('1 passed')
  })
})

function getMessage(stdout: string) {
  return stdout.split('\n').find((line) => line.includes('No tests matched'))
}
