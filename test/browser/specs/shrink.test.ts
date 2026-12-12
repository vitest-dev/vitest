import { expect, test } from 'vitest'
import { instances, runInlineBrowserTests } from './utils'

const queueTests = {
  'queue.test.js': /* js */ `
    import { expect, test } from 'vitest'

    // a queue that drops the jobs above its size limit
    function enqueue(jobs) {
      return jobs.filter((size) => size <= 500)
    }

    test('the queue keeps every job', async ({ random, annotate }) => {
      const jobs = random.many('jobs', () => random.int(0, 1000))
      console.log('jobs', jobs.length)
      await annotate(jobs.length + ' jobs')
      expect(enqueue(jobs)).toEqual(jobs)
    })
  `,
}

test('shrinks the random values of a failed test in the browser', async () => {
  // the same seed fails in Node.js, see test/e2e/test/config/shrink.test.ts
  const replaySeed = '505ea19c93ba8e71'
  const { results, stdout } = await runInlineBrowserTests(queueTests, {
    seed: 0,
    browser: { screenshotFailures: true },
    $cliOptions: { replaySeed, shrink: true },
  })
  expect(results).toHaveLength(instances.length)
  for (const module of results) {
    const [testCase] = module.children.allTests()
    expect(testCase.result().errors?.map((error) => error.message)).toEqual([
      'expected [] to deeply equal [ 501 ]',
    ])
    expect(testCase.attempts()[0].shrink).toMatchObject({
      shrunk: true,
      reproduced: true,
      tape: 'AQEAAwKr1arVAoT2goEI',
      example: '{ jobs: [501] }',
    })
    // the runs of smaller inputs take no screenshots
    const screenshots = testCase
      .artifacts()
      .filter((artifact) => artifact.type === 'internal:failureScreenshot')
    expect(screenshots).toHaveLength(1)
    // only the failed attempt and the run of the smallest input report them
    expect(testCase.annotations().map((annotation) => annotation.message)).toEqual([
      '2 jobs',
      '1 jobs',
    ])
  }
  expect(
    stdout
      .split('\n')
      .filter((line) => line.startsWith('jobs'))
      .sort(),
  ).toEqual(instances.flatMap(() => ['jobs 1', 'jobs 2']).sort())
})

test('the values of the smallest input have the place of each call in the browser', async () => {
  const { results } = await runInlineBrowserTests(
    {
      'dice.test.js': /* js */ `
        import { expect, test } from 'vitest'

        test('rolls a seven', ({ random }) => {
          expect(random.int(1, 6)).toBe(7)
        })
      `,
    },
    { seed: 0, shrink: true },
  )
  expect(results).toHaveLength(instances.length)
  for (const module of results) {
    const [testCase] = module.children.allTests()
    const calls = testCase.attempts().find((attempt) => attempt.shrink)?.shrink?.calls ?? []
    expect(
      calls.map(({ text, location }) => ({
        text,
        location: location && `${location.file.split('/').at(-1)}:${location.line}`,
      })),
    ).toEqual([{ text: 'random.int(1, 6) → 1', location: 'dice.test.js:5' }])
  }
})

test('the late errors of the runs of smaller inputs are 1 error in the browser', async () => {
  // the same seed fails in Node.js, see test/e2e/test/config/shrink.test.ts
  const replaySeed = '505ea19c93ba8e71'
  const { ctx, results } = await runInlineBrowserTests(
    {
      'queue.test.js': /* js */ `
        import { expect, test } from 'vitest'

        function enqueue(jobs) {
          return jobs.filter((size) => size <= 500)
        }

        test('the queue keeps every job', ({ random }) => {
          const jobs = random.many('jobs', () => random.int(0, 1000))
          // only the runs of smaller inputs have no jobs
          if (!jobs.length) {
            setTimeout(() => {
              throw new Error('the empty queue sent a late report')
            }, 20)
          }
          expect(enqueue(jobs)).toEqual(jobs)
        })

        test('next test', async () => {
          await new Promise((resolve) => setTimeout(resolve, 200))
        })
      `,
    },
    { seed: 0, $cliOptions: { replaySeed, shrink: true } },
  )
  expect(results).toHaveLength(instances.length)
  const errors: any[] = ctx?.state.getUnhandledErrors() ?? []
  expect(
    errors.map((error) => [error.VITEST_HIDDEN_RUN, error.message, error.VITEST_HIDDEN_RUN_COUNT]),
  ).toEqual(
    instances.map(() => ['the queue keeps every job', 'the empty queue sent a late report', 99]),
  )
})

test('shrinks a drawn value with the shrinker of fast-check in the browser', async () => {
  // the same seed fails in Node.js, see test/e2e/test/config/random-draw.test.ts
  const replaySeed = '2e37dd5036bfb756'
  const { results } = await runInlineBrowserTests(
    {
      'setup.js': /* js */ `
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
      `,
      'refund.test.js': /* js */ `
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
      `,
    },
    { seed: 0, setupFiles: ['./setup.js'], $cliOptions: { replaySeed, shrink: true } },
  )
  expect(results).toHaveLength(instances.length)
  for (const module of results) {
    const [testCase] = module.children.allTests()
    expect(testCase.result().errors?.map((error) => error.message)).toEqual([
      'expected [] to deeply equal [ -4 ]',
    ])
    expect(testCase.attempts()[0].shrink).toMatchObject({
      shrunk: true,
      reproduced: true,
      tape: 'AQEAAgKx6fDkBvKg4LUMAQABBwEDAgICAwM',
      example: '{ amounts: [-4] }',
    })
  }
})
