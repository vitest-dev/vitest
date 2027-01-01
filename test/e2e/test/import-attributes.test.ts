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
        experimental: { syncModuleRunner: { lazyImports: true } },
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

test.runIf(supportsImportAttributes).for(['forks', 'threads', 'vmThreads'] as const)(
  'vi.mock without a factory (%s)',
  async (pool) => {
    const { stderr, errorTree } = await runInlineTests(
      {
        ...files,
        'function.js': `export const fn = () => 1`,
        'redirect.txt': 'original',
        '__mocks__/redirect.txt': 'from __mocks__',
        'redirect.json': JSON.stringify({ original: true }),
        '__mocks__/redirect.json': JSON.stringify({ redirected: true }),
        'automock.test.js': /* js */ `
          import { expect, test, vi } from 'vitest'
          import json from './data.json' with { type: 'json' }
          import text from './text.txt' with { type: 'text' }
          import bytes from './text.txt' with { type: 'bytes' }
          vi.mock('./data.json')
          vi.mock('./text.txt')
          test('automock', () => {
            expect(json).toEqual({ value: 1 })
            expect(text).toBe('hello')
            expect(bytes).toBeInstanceOf(Uint8Array)
          })
        `,
        'spy.test.js': /* js */ `
          import { expect, test, vi } from 'vitest'
          import json from './data.json' with { type: 'json' }
          vi.mock('./data.json', { spy: true })
          test('spy', () => expect(json).toEqual({ value: 1 }))
        `,
        'redirect.test.js': /* js */ `
          import { expect, test, vi } from 'vitest'
          import json from './redirect.json' with { type: 'json' }
          import text from './redirect.txt' with { type: 'text' }
          vi.mock('./redirect.json')
          vi.mock('./redirect.txt')
          test('redirect', () => {
            expect(json).toEqual({ redirected: true })
            expect(text).toBe('from __mocks__')
          })
        `,
        'variants.test.js': /* js */ `
          import { expect, test, vi } from 'vitest'
          import source from './function.js' with { type: 'text' }
          import { fn } from './function.js'
          vi.mock('./function.js')
          test('imports with and without attributes', () => {
            expect(source).toBe('export const fn = () => 1')
            expect(vi.isMockFunction(fn)).toBe(true)
          })
        `,
        'remock.test.js': /* js */ `
          import { expect, test, vi } from 'vitest'
          test('a new mock replaces the automock', async () => {
            const load = async () => (await import('./text.txt', { with: { type: 'text' } })).default
            vi.doMock('./text.txt')
            expect(await load()).toBe('hello')
            vi.doMock('./text.txt', () => ({ default: 'factory' }))
            expect(await load()).toBe('factory')
            vi.doMock('./text.txt')
            expect(await load()).toBe('hello')
          })
        `,
      },
      {
        pool,
        experimental: { syncModuleRunner: { lazyImports: true } },
        $viteConfig: { experimental: importAttributes },
      },
    )
    expect(stderr).toBe('')
    expect(errorTree()).toMatchInlineSnapshot(`
      {
        "automock.test.js": {
          "automock": "passed",
        },
        "redirect.test.js": {
          "redirect": "passed",
        },
        "remock.test.js": {
          "a new mock replaces the automock": "passed",
        },
        "spy.test.js": {
          "spy": "passed",
        },
        "variants.test.js": {
          "imports with and without attributes": "passed",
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
    { experimental: { syncModuleRunner: { lazyImports: true } } },
  )
  expect(errorTree()).toEqual({ 'basic.test.js': { options: 'passed' } })
  expect(stderr.includes('Error:')).toBe(false)
})
