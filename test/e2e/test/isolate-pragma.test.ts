import type { TestUserConfig } from 'vitest/node'
import { expect, test } from 'vitest'
import { runInlineTests, StableTestFileOrderSorter } from '#test-utils'

function createFiles(pragmas: Partial<Record<'first' | 'second' | 'third' | 'last', string>>) {
  return {
    'state.ts': 'export const files: string[] = []',
    '1-first.test.ts': createTest('first', pragmas.first),
    '2-second.test.ts': createTest('second', pragmas.second),
    '3-third.test.ts': createTest('third', pragmas.third),
    '4-last.test.ts': createTest('last', pragmas.last),
  }
}

const sequence = { sequencer: StableTestFileOrderSorter }

test.for([
  ['forks', '// @vitest-isolate true'],
  ['threads', '// @vitest-isolate true'],
  ['forks', '/** @vitest-isolate true */'],
] as const)('%s: "%s" isolates file', async ([pool, pragma]) => {
  const { stderr, testTree } = await runInlineTests(createFiles({ third: pragma }), {
    pool,
    isolate: false,
    sequence,
  })

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-first.test.ts": {
        "first": "passed",
      },
      "2-second.test.ts": {
        "first,second": "passed",
      },
      "3-third.test.ts": {
        "third": "passed",
      },
      "4-last.test.ts": {
        "first,second,last": "passed",
      },
    }
  `)
})

test.for([
  { isolate: false, maxWorkers: 2 },
  { isolate: false, fileParallelism: false },
  { isolate: true },
] satisfies TestUserConfig[])('isolated file runs in a fresh worker %s', async (config) => {
  const { stderr, testTree } = await runInlineTests(
    createFiles({ third: '// @vitest-isolate true' }),
    { ...config, sequence },
  )

  expect(stderr).toBe('')
  expect(testTree()['3-third.test.ts']).toEqual({ third: 'passed' })
})

test.for(['forks', 'threads'] as const)(
  '%s: "@vitest-isolate false" shares worker',
  async (pool) => {
    const { stderr, testTree } = await runInlineTests(
      createFiles({ second: '// @vitest-isolate false', last: '// @vitest-isolate false' }),
      { pool, isolate: true, sequence },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-first.test.ts": {
          "first": "passed",
        },
        "2-second.test.ts": {
          "second": "passed",
        },
        "3-third.test.ts": {
          "third": "passed",
        },
        "4-last.test.ts": {
          "second,last": "passed",
        },
      }
    `)
  },
)

test('comment without a value is ignored', async () => {
  const { stderr, testTree } = await runInlineTests(createFiles({ third: '// @vitest-isolate' }), {
    isolate: false,
    sequence,
  })

  expect(stderr).toBe('')
  expect(testTree()['3-third.test.ts']).toEqual({ 'first,second,third': 'passed' })
})

test('comment is ignored in vm pools', async () => {
  const test = (name: string, pragma = '') => /* ts */ `${pragma}
import { test } from 'vitest'

process.env.__FILES = [process.env.__FILES, '${name}'].filter(Boolean).join(',')

test(process.env.__FILES, () => {})
`
  const { stderr, testTree } = await runInlineTests(
    {
      '1-first.test.ts': test('first'),
      '2-second.test.ts': test('second', '// @vitest-isolate true'),
      '3-third.test.ts': test('third'),
    },
    { pool: 'vmForks', sequence },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-first.test.ts": {
        "first": "passed",
      },
      "2-second.test.ts": {
        "first,second": "passed",
      },
      "3-third.test.ts": {
        "first,second,third": "passed",
      },
    }
  `)
})

function createTest(name: string, pragma = '') {
  return /* ts */ `${pragma}
import { test } from 'vitest'
import { files } from './state.ts'

files.push('${name}')

test(files.join(','), () => {})
`
}
