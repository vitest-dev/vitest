import type { TestModule } from 'vitest/node'
import { expect, test } from 'vitest'
import { instances, provider, runInlineBrowserTests } from './utils'

function testValues(modules: TestModule[]) {
  return Object.fromEntries(
    modules.map((module) => [
      module.project.name,
      [...module.children.allTests()][0].meta().values,
    ]),
  )
}

// with the same run seed, the seed depends on the file path and the test name, so both runs get the same values
function cartFile(setup: string) {
  return {
    'cart.test.js': /* js */ `
      import { test, vi } from 'vitest'
      import { cdp, page } from 'vitest/browser'

      test('adds an item to the cart', async ({ task }) => {
        vi.useFakeRandom()
        ${setup}
        document.body.innerHTML = '<button>Add</button>'
        // the trace view records the click
        await page.getByRole('button').click()
        task.meta.values = [Math.random(), crypto.randomUUID()]
        vi.useRealRandom()
      })
    `,
  }
}

test('the trace view does not take values from the fake', async () => {
  const untraced = await runInlineBrowserTests(cartFile(''), {
    seed: 0,
    browser: { traceView: 'off' },
  })
  // the default mode, 'failure-only', records every test
  const traced = await runInlineBrowserTests(cartFile(''), { seed: 0 })
  expect(untraced.stderr).toReportNoErrors()
  expect(traced.stderr).toReportNoErrors()
  expect(testValues(traced.results)).toEqual(testValues(untraced.results))
})

test.runIf(provider.name === 'playwright')(
  'cdp listeners do not take values from the fake',
  async () => {
    const config = { seed: 0, browser: { instances: [{ browser: 'chromium' as const }] } }
    const plain = await runInlineBrowserTests(cartFile(''), config)
    const listening = await runInlineBrowserTests(
      cartFile(`cdp().on('Runtime.consoleAPICalled', () => {})`),
      config,
    )
    expect(plain.stderr).toReportNoErrors()
    expect(listening.stderr).toReportNoErrors()
    expect(testValues(listening.results)).toEqual(testValues(plain.results))
  },
)

test('fakeRandom.enableGlobally replaces the functions before the test file loads', async () => {
  const files = {
    // keeps a reference when it loads, as lodash does
    'dice.js': /* js */ `
      const nativeRandom = Math.random
      export const roll = () => Math.floor(nativeRandom() * 6) + 1
    `,
    'dice.test.js': /* js */ `
      import { test } from 'vitest'
      import { roll } from './dice.js'

      test('rolls the dice', ({ task }) => {
        task.meta.values = [roll(), roll(), roll()]
      })
    `,
  }
  const first = await runInlineBrowserTests(files, {
    seed: 0,
    fakeRandom: { enableGlobally: true },
  })
  const second = await runInlineBrowserTests(files, {
    seed: 0,
    fakeRandom: { enableGlobally: true },
  })
  expect(first.stderr).toReportNoErrors()
  expect(second.stderr).toReportNoErrors()
  expect(testValues(second.results)).toEqual(testValues(first.results))
})

test('the fakeRandom option replaces the functions in the test, its aroundEach hooks and their fixtures', async () => {
  const files = {
    'cart.test.js': /* js */ `
      import { expect, test as base, vi } from 'vitest'

      const realRandom = Math.random

      const test = base.extend({
        cart: async ({}, use) => {
          await use({ id: crypto.randomUUID(), fake: vi.isFakeRandom() })
        },
      })

      test.aroundEach(async (runTest, { task, cart }) => {
        task.meta.values = [cart.id, Math.random()]
        task.meta.fakes = [cart.fake, vi.isFakeRandom()]
        await runTest()
        task.meta.fakes.push(vi.isFakeRandom())
      })

      test('adds an item to the cart', { fakeRandom: true }, ({ task }) => {
        task.meta.values.push(Math.random())
        task.meta.fakes.push(vi.isFakeRandom())
      })

      test('has the real functions after the test', () => {
        expect(Math.random).toBe(realRandom)
      })
    `,
  }
  const first = await runInlineBrowserTests(files, { seed: 0 })
  const second = await runInlineBrowserTests(files, { seed: 0 })
  expect(first.stderr).toReportNoErrors()
  expect(second.stderr).toReportNoErrors()
  for (const module of first.results) {
    const [testCase] = module.children.allTests()
    // the fixture, the hook, the test, and the hook after the test
    expect(testCase.meta().fakes, module.project.name).toEqual([true, true, true, true])
  }
  expect(testValues(second.results)).toEqual(testValues(first.results))
})

test('the fakes and the fakeRandom option still throw in concurrent tests in the browser', async () => {
  const { results } = await runInlineBrowserTests(
    {
      'order.test.js': /* js */ `
        import { test, vi } from 'vitest'

        vi.useFakeRandom()

        test.concurrent('creates an order id', () => {
          crypto.randomUUID()
        })
      `,
      'cart.test.js': /* js */ `
        import { test } from 'vitest'

        test.concurrent('adds an item to the cart', { fakeRandom: true }, () => {})
      `,
    },
    // concurrent tests cannot take the failure screenshot
    { browser: { screenshotFailures: false } },
  )
  expect(results).toHaveLength(instances.length * 2)
  const messages = results.flatMap((module) =>
    [
      ...module.errors(),
      ...[...module.children.allTests()].flatMap((testCase) => testCase.result().errors ?? []),
    ].map((error) => {
      // the browser reports the error of the collection as the cause of a failed import
      const cause = error.cause
      const message =
        typeof cause === 'object' && cause && 'message' in cause
          ? String(cause.message)
          : error.message
      return `${module.moduleId.split('/').at(-1)}: ${message}`
    }),
  )
  expect([...new Set(messages)].sort()).toMatchInlineSnapshot(`
    [
      "cart.test.js: The "fakeRandom" option cannot be used in the concurrent test "adds an item to the cart" on Node.js 22 and in browser mode, because tests that run at the same time share the random functions. Use \`context.random\` instead, or set \`concurrent: false\` on the test and on its suites.",
      "order.test.js: The fake random functions cannot be used in concurrent tests and suites on Node.js 22 and in browser mode, because their values would depend on the order of the calls. Use \`context.random\` or \`vi.createRandom()\` instead.",
    ]
  `)
})
