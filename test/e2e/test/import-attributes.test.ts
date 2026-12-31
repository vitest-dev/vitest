import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'
import { importAttributes, supportsImportAttributes } from '../fixtures/import-attributes'

const files = {
  'package.json': JSON.stringify({ type: 'module' }),
  'text.txt': 'hello',
  'data.json': JSON.stringify({ value: 1 }),
  'module.ts': `export const x: number = 1`,
  'node_modules/package/package.json': JSON.stringify({ name: 'package', main: './index.js' }),
  'node_modules/package/text.txt': 'package',
}

test.runIf(supportsImportAttributes).for(['forks', 'threads', 'vmThreads'] as const)(
  'text, bytes and JSON imports (%s)',
  async (pool) => {
    const { stderr, errorTree } = await runInlineTests(
      {
        ...files,
        'basic.test.ts': /* ts */ `
          import { expect, test } from 'vitest'
          import text from './text.txt' with { type: 'text' }
          import bytes from './text.txt' with { type: 'bytes' }
          import source from './module.ts' with { type: 'text' }
          import packageText from 'package/text.txt' with { type: 'text' }
          import json from './data.json' with { type: 'json' }
          import { value } from './data.json'
          import { x } from './module.ts'
          import defer * as deferred from './text.txt' with { type: 'text' }

          test('static', () => {
            expect(text).toBe('hello')
            expect(Array.from(bytes)).toEqual([104, 101, 108, 108, 111])
            expect(source).toBe('export const x: number = 1')
            expect(packageText).toBe('package')
            expect(json).toEqual({ value: 1 })
            expect([value, x]).toEqual([1, 1])
            expect(deferred.default).toBe('hello')
          })
          test('dynamic', async () => {
            const { default: text } = await import('./module.ts', { with: { type: 'text' } })
            expect(text).toBe('export const x: number = 1')
          })
        `,
        'named.test.ts': `import { value } from './data.json' with { type: 'json' }\nconsole.log(value)`,
        'mock.test.ts': /* ts */ `
          import { expect, test, vi } from 'vitest'
          import json from './data.json' with { type: 'json' }
          import text from './text.txt' with { type: 'text' }
          vi.mock('./data.json', async () => ({ default: 'mocked' }))
          vi.mock('./text.txt', () => ({ default: 'mocked' }))
          test('mocked', () => expect([json, text]).toEqual(['mocked', 'mocked']))
        `,
      },
      {
        pool,
        experimental: { lazyImports: true },
        $viteConfig: { experimental: importAttributes },
      },
    )
    expect(stderr).toContain('SyntaxError')
    expect(errorTree()).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "dynamic": "passed",
          "static": "passed",
        },
        "mock.test.ts": {
          "mocked": "passed",
        },
        "named.test.ts": {
          "__module_errors__": [
            "The requested module '/data.json' does not provide an export named 'value'",
          ],
        },
      }
    `)
  },
)

test('the options of import() are checked', async () => {
  const { stderr, errorTree } = await runInlineTests(
    {
      ...files,
      'basic.test.js': /* js */ `
        import { expect, test } from 'vitest'
        const load = (options) => import('./module.ts', options)
        test('options', async () => {
          await expect(load(1)).rejects.toThrow(TypeError)
          await expect(load({ with: 1 })).rejects.toThrow(TypeError)
          await expect(load({ with: { type: 1 } })).rejects.toThrow(TypeError)
          expect((await load({ with: {} })).x).toBe(1)
        })
      `,
    },
    { experimental: { lazyImports: true } },
  )
  expect(errorTree()).toEqual({ 'basic.test.js': { options: 'passed' } })
  expect(stderr.includes('Error:')).toBe(false)
})
