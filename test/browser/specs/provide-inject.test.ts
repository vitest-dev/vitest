import { expect, test } from 'vitest'
import { instances, runInlineBrowserTests } from './utils'

test('inject keeps structured clone types provided in globalSetup', async () => {
  const { stderr, testTree } = await runInlineBrowserTests(
    {
      'global-setup.ts': /* ts */ `
        import type { TestProject } from 'vitest/node'

        export default function setup(project: TestProject) {
          const cyclic: Record<string, unknown> = { name: 'cyclic' }
          cyclic.self = cyclic
          project.provide('set', new Set([1, 2]))
          project.provide('map', new Map([['a', 1]]))
          project.provide('date', new Date(0))
          project.provide('regexp', /ab+c/gi)
          project.provide('bigint', 10n)
          project.provide('cyclic', cyclic)
        }
      `,
      'basic.test.ts': /* ts */ `
        import { expect, inject, test } from 'vitest'

        test('set', () => {
          expect(inject('set')).toEqual(new Set([1, 2]))
        })

        test('map', () => {
          expect(inject('map')).toEqual(new Map([['a', 1]]))
        })

        test('date', () => {
          expect(inject('date')).toEqual(new Date(0))
        })

        test('regexp', () => {
          expect(inject('regexp')).toEqual(/ab+c/gi)
        })

        test('bigint', () => {
          expect(inject('bigint')).toBe(10n)
        })

        test('cyclic', () => {
          const cyclic = inject('cyclic')
          expect(cyclic.self).toBe(cyclic)
        })
      `,
    },
    {
      globalSetup: ['./global-setup.ts'],
      browser: {
        instances: instances.slice(0, 1),
      },
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "bigint": "passed",
        "cyclic": "passed",
        "date": "passed",
        "map": "passed",
        "regexp": "passed",
        "set": "passed",
      },
    }
  `)
})
