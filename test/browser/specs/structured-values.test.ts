import { expect, test } from 'vitest'
import { instances, runInlineBrowserTests } from './utils'

test('provide, inject and task meta keep structured clone types', async () => {
  const { stderr, results } = await runInlineBrowserTests(
    {
      'global-setup.js': /* js */ `
        export default ({ provide }) => {
          provide('values', {
            set: new Set([1, 2]),
            map: new Map([['a', 1]]),
            date: new Date(0),
            bigint: 1n,
            nested: { missing: undefined },
          })
        }
      `,
      'values.test.js': /* js */ `
        import { expect, inject, test } from 'vitest'

        test('values', ({ task }) => {
          const values = inject('values')
          expect(values.set).toBeInstanceOf(Set)
          expect(values).toEqual({
            set: new Set([1, 2]),
            map: new Map([['a', 1]]),
            date: new Date(0),
            bigint: 1n,
            nested: { missing: undefined },
          })
          expect(Object.hasOwn(values.nested, 'missing')).toBe(true)

          task.meta.values = {
            set: new Set([3]),
            map: new Map([['b', 2]]),
            date: new Date(1),
            bigint: 2n,
            nested: { missing: undefined },
          }
        })
      `,
    },
    { globalSetup: './global-setup.js' },
  )
  expect(stderr).toReportNoErrors()
  expect(results).toHaveLength(instances.length)
  for (const module of results) {
    const testCase = [...module.children.allTests()][0]
    expect(testCase.result().state).toBe('passed')
    const values = testCase.meta().values as Record<string, any>
    expect(values.set).toBeInstanceOf(Set)
    expect(values).toEqual({
      set: new Set([3]),
      map: new Map([['b', 2]]),
      date: new Date(1),
      bigint: 2n,
      nested: { missing: undefined },
    })
    expect(Object.hasOwn(values.nested, 'missing')).toBe(true)
  }
})
