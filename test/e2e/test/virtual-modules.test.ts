import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

test.for(['forks', 'vmForks'] as const)(
  'imports a virtual module with an absolute id in %s',
  async (pool) => {
    const { stderr, testTree } = await runInlineTests(
      {
        'vitest.config.js': `
          export default {
            plugins: [{
              name: 'virtual',
              resolveId: (id) => id === '/@virtual' ? id : undefined,
              load: (id) => id === '/@virtual' ? 'export const value = 1' : undefined,
            }],
          }
        `,
        'basic.test.js': `
          import { expect, test } from 'vitest'
          import { value } from '/@virtual'

          test('has the exported value', () => {
            expect(value).toBe(1)
          })
        `,
      },
      { pool },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "has the exported value": "passed",
        },
      }
    `)
  },
)
