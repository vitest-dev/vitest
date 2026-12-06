import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

// the preload keeps the worker from starting until the server transformed `dep.js`,
// which only happens before the worker requests it if the server prewarms the graph
function runPrewarmTest(options: {
  pool: string
  prewarmed: boolean
  timeout: number
  test?: string
}) {
  return runInlineTests({
    'wait.mjs': `
      import { existsSync } from 'node:fs'
      const marker = new URL('./transformed', import.meta.url)
      const sleep = new Int32Array(new SharedArrayBuffer(4))
      const deadline = Date.now() + ${options.timeout}
      while (!existsSync(marker) && Date.now() < deadline) {
        Atomics.wait(sleep, 0, 0, 10)
      }
      process.env.PREWARMED = String(existsSync(marker))
    `,
    'vitest.config.js': `
      import { writeFileSync } from 'node:fs'
      import { defineConfig } from 'vitest/config'

      export default defineConfig({
        plugins: [{
          name: 'marker',
          transform(_, id) {
            if (id.endsWith('/dep.js')) {
              writeFileSync(new URL('./transformed', import.meta.url), '')
            }
          },
        }],
        test: {
          pool: '${options.pool}',
          execArgv: ['--import', new URL('./wait.mjs', import.meta.url).href],
          ${options.test ?? ''}
        },
      })
    `,
    'dep.js': `export const dep = 'dep'`,
    'basic.test.js': `
      import { expect, test } from 'vitest'
      import { dep } from './dep.js'

      test('prewarmed', () => {
        expect(dep).toBe('dep')
        expect(process.env.PREWARMED).toBe('${options.prewarmed}')
      })
    `,
  })
}

test.for(['forks', 'threads'] as const)(
  '%s pool transforms the test file imports while the worker starts',
  async (pool) => {
    const { stderr, testTree } = await runPrewarmTest({ pool, prewarmed: true, timeout: 5000 })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "prewarmed": "passed",
        },
      }
    `)
  },
)

test.for(['forks', 'threads'] as const)(
  '%s pool does not prewarm when a single non-isolated worker runs all files',
  async (pool) => {
    const { stderr, testTree } = await runPrewarmTest({
      pool,
      prewarmed: false,
      timeout: 500,
      test: 'isolate: false, maxWorkers: 1,',
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "prewarmed": "passed",
        },
      }
    `)
  },
)
