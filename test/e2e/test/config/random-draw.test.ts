import type { TestCase, TestModule } from 'vitest/node'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

const fastCheckAdapter = /* js */ `
import fc from 'fast-check'
import { xoroshiro128plus } from 'pure-rand/generator/xoroshiro128plus'
import { vi } from 'vitest'

vi.addRandomAdapter({
  label: 'fast-check',
  test: (value) => value instanceof fc.Arbitrary,
  generate: (arbitrary, random) => {
    const run = random.int(0, 99)
    const generated = arbitrary.generate(
      new fc.Random(xoroshiro128plus(random.uint32())),
      2 + Math.floor(Math.log10(run + 1)),
    )
    return { value: generated.value, context: generated }
  },
  shrink: (arbitrary, _value, generated) =>
    arbitrary
      .shrink(generated.value_, generated.context)
      .map((value) => ({ value: value.value, context: value })),
})
`

// the inline snapshots have the seeds of the run seed 0, and the search is off by default
function runSeededTests(...[structure, config, ...rest]: Parameters<typeof runInlineTests>) {
  return runInlineTests(
    { 'setup.js': fastCheckAdapter, ...structure },
    { seed: 0, shrink: true, setupFiles: ['./setup.js'], ...config },
    ...rest,
  )
}

function findTest(modules: TestModule[], name: string): TestCase {
  const testCase = modules
    .flatMap((module) => [...module.children.allTests()])
    .find((testCase) => testCase.fullName === name)
  if (!testCase) {
    throw new Error(`The test "${name}" was not found.`)
  }
  return testCase
}

// on Windows, the replay command quotes arguments for PowerShell
function normalizeCommand(command: string): string {
  if (process.platform !== 'win32') {
    return command
  }
  return command.replace(/"((?:[^"`]|`.)*)"/g, (_, value: string) => {
    return `'${value.replace(/`(.)/g, '$1').replace(/'/g, `'\\''`)}'`
  })
}

// The time of shrinking changes on every run. The empty first and last lines put the quotes of an
// inline snapshot on their own lines.
function seedLines(stderr: string): string {
  const lines = stderr
    .replace(/^ +Replay {2}.*$/gm, normalizeCommand)
    .replace(/(try|tries) \((\d+ms|\d+\.\d+s)/g, '$1 (<time>')
    .split('\n')
    .filter((line) =>
      /^ FAIL |^ +(Failed|Reproduced|Tape|Original|Shrunk|Values|Keep|Replay) {2}|^ {13} *\S/.test(
        line,
      ),
    )
  return lines.length ? `\n${lines.join('\n')}\n` : ''
}

// the `Tapes` row of the summary
function tapesSummary(stdout: string): string[] {
  const lines = stdout.split('\n')
  const start = lines.findIndex((line) => /^ +Tapes {2}/.test(line))
  if (start === -1) {
    return []
  }
  const end = lines.findIndex((line, index) => index > start && !line.startsWith(' '.repeat(13)))
  return lines.slice(start, end)
}

const refundTests = /* js */ `
import fc from 'fast-check'
import { expect, test } from 'vitest'

// a refund above 3 needs a manager, so the automatic refunds skip it
function refund(amounts) {
  return amounts.filter((amount) => amount >= -3)
}

test('every refund is paid', ({ random }) => {
  const amounts = random.draw('amounts', fc.array(fc.integer({ min: -100, max: 100 })))
  expect(refund(amounts)).toEqual(amounts)
})
`

test('shrinks a drawn value with the shrinker of fast-check, and the tape replays it', async () => {
  const name = 'every refund is paid'
  const { stderr, results } = await runSeededTests({
    'refund.test.js': refundTests.replace(
      '({ random }) => {',
      '{ repeats: 99 }, ({ random }) => {',
    ),
  })
  const testCase = findTest(results, name)
  // the first failed run has the error of the shrunk input
  expect(testCase.result().errors?.[0].message).toMatchInlineSnapshot(
    `"expected [] to deeply equal [ -4 ]"`,
  )
  expect(seedLines(stderr)).toMatchInlineSnapshot(`
    "
     FAIL  refund.test.js > every refund is paid
         Failed  80 of 100 runs
       Original  AssertionError: expected [ 1, -2, +0, 2 ] to deeply equal [ 1, -68, -93, -73, -2, +0, 2 ]
         Shrunk  to smaller random values in 28 tries (<time>)
           Keep  examples: [{ amounts: [-4] }]
         Replay  vitest run refund.test.js -t '^every refund is paid$' --seed 0 --replay-seed 2e37dd5036bfb756:AQEAAgKx6fDkBvKg4LUMAQABBwEDAgICAwM
    "
  `)
  const failed = testCase.attempts().find((attempt) => attempt.shrink)!
  expect(failed.shrink).toMatchObject({ shrunk: true, reproduced: true })

  const replay = await runSeededTests(
    { 'refund.test.js': refundTests },
    { $cliOptions: { replaySeed: `${failed.seed}:${failed.shrink!.tape}` } },
  )
  expect(
    replay.stdout
      .split('\n')
      .find((line) => line.includes('Replaying'))
      ?.trim(),
  ).toMatchInlineSnapshot(`"Replaying seed "2e37dd5036bfb756" with its tape"`)
  const replayed = findTest(replay.results, name)
  expect(replayed.result().errors?.map((error) => error.message)).toMatchInlineSnapshot(`
    [
      "expected [] to deeply equal [ -4 ]",
    ]
  `)
  expect(replayed.attempts().map((attempt) => attempt.shrink)).toEqual([undefined])
})

test('a replay tells that a draw cannot take each shrink step of the tape', async () => {
  // the tape has 7 steps for an array of 7 amounts, and the array has 2 items at most now
  const { stderr, stdout } = await runSeededTests(
    {
      'refund.test.js': refundTests.replace(
        'fc.integer({ min: -100, max: 100 }))',
        'fc.integer({ min: -100, max: 100 }), { maxLength: 2 })',
      ),
    },
    { $cliOptions: { replaySeed: '2e37dd5036bfb756:AQEAAgKx6fDkBvKg4LUMAQABBwEDAgICAwM' } },
  )
  expect(stderr).toBe('')
  expect(tapesSummary(stdout)).toMatchInlineSnapshot(`
    [
      "      Tapes  1 does not fit the code",
      "             ↳ refund.test.js",
      "               · every refund is paid: the draws of random took one shrink step, and the tape has 7",
      "             the code changed after the search, so the tape does not test the original input",
    ]
  `)
})

test('an example sets the value of a draw without calling the adapter', async () => {
  const { stderr, results } = await runSeededTests({
    'refund.test.js': refundTests.replace(
      "test('every refund is paid', ({ random }) => {",
      "test('every refund is paid', { examples: [{ amounts: [-4] }, { amounts: [1, -2] }] }, ({ random }) => {",
    ),
  })
  const testCase = findTest(results, 'every refund is paid')
  expect(testCase.attempts().map((attempt) => [attempt.state, attempt.example]))
    .toMatchInlineSnapshot(`
      [
        [
          "failed",
          0,
        ],
        [
          "passed",
          1,
        ],
        [
          "passed",
          undefined,
        ],
      ]
    `)
  expect(seedLines(stderr)).toMatchInlineSnapshot(`
    "
     FAIL  refund.test.js > every refund is paid
         Failed  1 of 3 runs: 1st example
         Replay  vitest run refund.test.js -t '^every refund is paid$' --seed 0
    "
  `)
})

test('a draw without an adapter returns its value, and an example replaces it', async () => {
  const { stderr, results } = await runSeededTests({
    'retry.test.js': /* js */ `
      import { test } from 'vitest'

      test('retries the request', { examples: [{ retries: 2 }] }, ({ random, task }) => {
        const retries = random.draw('retries', 5)
        task.meta.retries = [...(task.meta.retries ?? []), retries]
      })
    `,
  })
  expect(stderr).toBe('')
  expect(findTest(results, 'retries the request').meta().retries).toEqual([2, 5])
})

test('prints the value of a draw next to the other random values', async () => {
  const { stderr } = await runSeededTests({
    'refund.test.js': /* js */ `
      import fc from 'fast-check'
      import { expect, test } from 'vitest'

      test('refunds below the limit are paid', { repeats: 30 }, ({ random }) => {
        const amounts = random.draw('amounts', fc.array(fc.integer({ min: -100, max: 100 })))
        const limit = random.int(0, 50)
        expect(amounts.filter((amount) => amount >= -limit)).toEqual(amounts)
      })
    `,
  })
  expect(seedLines(stderr)).toMatchInlineSnapshot(`
    "
     FAIL  refund.test.js > refunds below the limit are paid
         Failed  21 of 31 runs
       Original  AssertionError: expected [ 4, -35, 51, 15 ] to deeply equal [ 4, -48, -35, -92, 51, -98, -41, 15 ]
         Shrunk  to smaller random values in 27 tries (<time>)
         Values  amounts → [-1]
                 random.int(0, 50) → 0 (refund.test.js:7:30)
           Keep  seeds: ['ff9f337a6fad037d:AQEAAwKJkZH2Ctna6pEPAQABCQEAAgEBAQEBAg']
         Replay  vitest run refund.test.js -t '^refunds below the limit are paid$' --seed 0 --replay-seed ff9f337a6fad037d:AQEAAwKJkZH2Ctna6pEPAQABCQEAAgEBAQEBAg
    "
  `)
})

test('shrinks the draws of a hook, of a fixture and of concurrent tests', async () => {
  const { results } = await runSeededTests({
    'order.test.js': /* js */ `
      import fc from 'fast-check'
      import { beforeEach, describe, expect, test as base } from 'vitest'

      const test = base.extend({
        order: async ({ random }, use) => {
          const order = fc.record({ quantity: fc.nat(50), price: fc.integer({ min: -5, max: 500 }) })
          await use(random.draw('order', order))
        },
      })

      let stock
      beforeEach(({ random }) => {
        stock = random.draw('stock', fc.nat(100))
      })

      test('the total of an order is not negative', { repeats: 30 }, ({ order }) => {
        expect(order.quantity * order.price).toBeGreaterThanOrEqual(0)
      })

      test('the stock covers the order', { repeats: 30 }, ({ order }) => {
        expect(order.quantity).toBeLessThanOrEqual(stock)
      })

      describe.concurrent('transfers', () => {
        for (const account of ['savings', 'checking']) {
          test(account, { repeats: 30 }, async ({ random }) => {
            const balance = random.draw('balance', fc.nat(1000))
            await new Promise((resolve) => setTimeout(resolve, 1))
            const amount = random.draw('amount', fc.nat(1000))
            expect(amount).toBeLessThanOrEqual(balance)
          })
        }
      })
    `,
  })
  const examples = Object.fromEntries(
    results
      .flatMap((module) => [...module.children.allTests()])
      .map((testCase) => [
        testCase.fullName,
        testCase.attempts().find((attempt) => attempt.shrink)?.shrink?.example,
      ]),
  )
  expect(examples).toMatchInlineSnapshot(`
    {
      "the stock covers the order": "{ stock: 0, order: { quantity: 1, price: 0 } }",
      "the total of an order is not negative": "{ stock: 0, order: { quantity: 1, price: -1 } }",
      "transfers > checking": "{ stock: 0, balance: 0, amount: 1 }",
      "transfers > savings": "{ stock: 0, balance: 0, amount: 1 }",
    }
  `)
})

test('a setup file that runs for each test file of a worker registers a single adapter', async () => {
  const testFile = /* js */ `
    import { test } from 'vitest'

    test('retries the request', ({ random, task }) => {
      const calls = globalThis.adapterCalls ?? 0
      random.draw('retries', 5)
      task.meta.adapterCalls = globalThis.adapterCalls - calls
    })
  `
  const { stderr, results } = await runSeededTests(
    {
      // the adapter counts the calls of its `test` function
      'setup.js': fastCheckAdapter.replace(
        'test: (value) => value instanceof fc.Arbitrary',
        'test: (value) => (globalThis.adapterCalls = (globalThis.adapterCalls ?? 0) + 1) && value instanceof fc.Arbitrary',
      ),
      'first.test.js': testFile,
      'second.test.js': testFile,
      'third.test.js': testFile,
    },
    { isolate: false, fileParallelism: false },
  )
  expect(stderr).toBe('')
  expect(
    results.flatMap((module) =>
      [...module.children.allTests()].map((testCase) => testCase.meta().adapterCalls),
    ),
  ).toEqual([1, 1, 1])
})
