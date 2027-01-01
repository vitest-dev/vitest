import { expect, test } from 'vitest'
import { runInlineTests, StableTestFileOrderSorter } from '../../test-utils'

test.each([1, 2])(
  'the environment is shared between tests with maxWorkers: %s',
  async (maxWorkers) => {
    const testCode = `
test('document is the same', () => {
  expect(__vitest_worker__.ctx.config.isolate).toBe(false)
  expect(__vitest_worker__.ctx.config.maxWorkers).toBe(${maxWorkers})
  expect(globalThis.__document ??= document).toBe(document)
})
    `
    const { stderr } = await runInlineTests(
      {
        '1.test.js': testCode,
        '2.test.js': testCode,
        '3.test.js': testCode,
        '4.test.js': testCode,
        'vitest.config.js': {
          test: {
            environment: 'happy-dom',
            globals: true,
            isolate: false,
          },
        },
      },
      {
        sequence: { sequencer: StableTestFileOrderSorter },
        maxWorkers,
      },
    )

    expect(stderr).toBe('')
  },
)

test.each([1, 2])(
  'files are grouped by environment to reuse workers with maxWorkers: %s',
  async (maxWorkers) => {
    const environments = ['node', 'happy-dom', 'jsdom']
    const files = Array.from({ length: 18 }, (_, index) => {
      const environment = environments[Math.floor(index / 2) % environments.length]
      const name = `${String(index).padStart(2, '0')}-${environment}.test.js`
      return [name, `// @vitest-environment ${environment}\ntest('passes', () => {})`]
    })
    const order: string[] = []

    const { stderr, ctx } = await runInlineTests(
      {
        ...Object.fromEntries(files),
        'vitest.config.js': { test: { globals: true, isolate: false } },
      },
      {
        sequence: { sequencer: StableTestFileOrderSorter },
        maxWorkers,
        reporters: [
          {
            onTestModuleStart(testModule) {
              order.push(testModule.relativeModuleId)
            },
          },
        ],
      },
    )

    expect(stderr).toBe('')
    expect(order).toHaveLength(files.length)
    expect(ctx!.state.workersSpawned).toBeLessThanOrEqual(environments.length * maxWorkers)

    if (maxWorkers === 1) {
      expect(order).toMatchInlineSnapshot(`
        [
          "00-node.test.js",
          "01-node.test.js",
          "06-node.test.js",
          "07-node.test.js",
          "12-node.test.js",
          "13-node.test.js",
          "02-happy-dom.test.js",
          "03-happy-dom.test.js",
          "08-happy-dom.test.js",
          "09-happy-dom.test.js",
          "14-happy-dom.test.js",
          "15-happy-dom.test.js",
          "04-jsdom.test.js",
          "05-jsdom.test.js",
          "10-jsdom.test.js",
          "11-jsdom.test.js",
          "16-jsdom.test.js",
          "17-jsdom.test.js",
        ]
      `)
    }
  },
)
