import type { ViteUserConfig } from 'vitest/config'
import type { Vitest } from 'vitest/node'
import { resolve } from 'pathe'
import { describe, expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests, runVitest, useFS } from '#test-utils'

const bundled = (): ViteUserConfig => ({
  environments: { ssr: { isBundled: true } },
})

const basic = {
  'src/sum.ts': 'export const sum = (a: number, b: number) => a + b',
  'sum.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { sum } from './src/sum'

test('sum', () => {
  expect(sum(1, 2)).toBe(3)
})
`,
  'other.test.ts': /* ts */ `
import { test } from 'vitest'

test('other', () => {})
`,
}

function getChunkRequests(vitest: Vitest) {
  const requests: Record<string, number> = {}
  for (const [url, durations] of Object.entries(vitest.state.metadata[''].duration)) {
    if (url.startsWith('./')) {
      requests[url.replace(/-[\w-]{8}\.js$/, '.js')] = durations.length
    }
  }
  return requests
}

describe.skipIf(!rolldownVersion)('full bundle mode', () => {
  test('reports the position in the source file', async () => {
    const { ctx, errorTree } = await runInlineTests(
      {
        'nested/fail.test.ts': /* ts */ `
import { expect, test } from 'vitest'

interface Removed { value: number }

test('fails', () => {
  expect(1).toBe(2)
})
`,
      },
      { $viteConfig: bundled() },
    )

    expect(ctx!.projects[0].vite.environments.ssr.bundledDev).toBeDefined()
    expect(errorTree({ stackTrace: true })).toMatchInlineSnapshot(`
      {
        "nested/fail.test.ts": {
          "fails": [
            "expected 1 to be 2 // Object.is equality
          at nested/fail.test.ts:7:13",
          ],
        },
      }
    `)
  })

  test('reports the position in a dynamically imported file', async () => {
    const { errorTree } = await runInlineTests(
      {
        'src/lazy.ts': /* ts */ `
interface Removed { value: number }

export function fail() {
  throw new Error('lazy')
}
`,
        'lazy.test.ts': /* ts */ `
import { test } from 'vitest'

test('fails', async () => {
  const { fail } = await import('./src/lazy')
  fail()
})
`,
      },
      { $viteConfig: bundled() },
    )

    expect(errorTree({ stackTrace: true })).toMatchInlineSnapshot(`
      {
        "lazy.test.ts": {
          "fails": [
            "lazy
          at fail (src/lazy.ts:5:9)
          at lazy.test.ts:6:3",
          ],
        },
      }
    `)
  })

  test('filters tests by the line number', async () => {
    const root = resolve(process.cwd(), `vitest-test-${crypto.randomUUID()}`)
    useFS(root, {
      'lines.test.ts': `import { test } from 'vitest'

test('first', () => {})

test('second', () => {})
`,
    })
    const { stderr, testTree } = await runVitest({
      root,
      $viteConfig: bundled(),
      $cliFilters: [`${root}/lines.test.ts:5`],
      includeTaskLocation: true,
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "lines.test.ts": {
          "first": "skipped",
          "second": "passed",
        },
      }
    `)
  })

  test('writes inline snapshots to the source file', async () => {
    const { fs, stderr } = await runInlineTests(
      {
        'snapshot.test.ts': `import { expect, test } from 'vitest'

test('snapshot', () => {
  expect({ a: 1 }).toMatchInlineSnapshot()
})
`,
      },
      { $viteConfig: bundled(), update: 'new' },
    )

    expect(stderr).toBe('')
    expect(fs.readFile('snapshot.test.ts')).toMatchInlineSnapshot(`
      "import { expect, test } from 'vitest'

      test('snapshot', () => {
        expect({ a: 1 }).toMatchInlineSnapshot(\`
          {
            "a": 1,
          }
        \`)
      })
      "
    `)
  })

  test('runs only related tests', async () => {
    const { stderr, testTree } = await runInlineTests(basic, {
      $viteConfig: bundled(),
      related: ['src/sum.ts'],
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "sum.test.ts": {
          "sum": "passed",
        },
      }
    `)
  })

  test('runs only related tests when dependencies are recorded', async () => {
    const config = { cache: true, experimental: { recordDependencies: true } }
    const { fs } = await runInlineTests(basic, { ...config, $viteConfig: bundled() })
    const { stderr, testTree } = await runVitest({
      ...config,
      $viteConfig: bundled(),
      root: fs.root,
      related: ['src/sum.ts'],
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "sum.test.ts": {
          "sum": "passed",
        },
      }
    `)
  })

  test('reports a syntax error that fails the build', async () => {
    const { exitCode, stderr } = await runInlineTests(
      { ...basic, 'syntax.test.ts': 'const = 1' },
      { $viteConfig: bundled() },
    )

    expect(exitCode).toBe(1)
    expect(stderr).toContain('syntax.test.ts:1:7')
    expect(stderr).toContain('The last full bundle mode build has failed.')
  })

  test('bundles tests that use a custom environment', async () => {
    const { stderr, testTree } = await runInlineTests(
      {
        ...basic,
        'environment.ts': /* ts */ `
export default {
  name: 'custom',
  viteEnvironment: 'client',
  setup: () => ({ teardown() {} }),
}
`,
      },
      {
        $viteConfig: { experimental: { bundledDev: true } },
        environment: './environment.ts',
      },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "other.test.ts": {
          "other": "passed",
        },
        "sum.test.ts": {
          "sum": "passed",
        },
      }
    `)
  })

  test.for(['forks', 'threads', 'vmForks', 'vmThreads'] as const)(
    'requests every chunk once per test file in %s',
    async (pool) => {
      const { ctx, stderr, testTree } = await runInlineTests(
        {
          'src/base.ts': 'export const base = 1',
          'src/shared.ts': `import { base } from './base'; export const shared = base + 1`,
          'base.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { base } from './src/base'

test('base', () => expect(base).toBe(1))
`,
          'first.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { base } from './src/base'
import { shared } from './src/shared'

test('first', () => expect(shared).toBe(base + 1))
`,
          'second.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { base } from './src/base'
import { shared } from './src/shared'

test('second', () => expect(shared).toBe(base + 1))
`,
        },
        { $viteConfig: bundled(), pool },
      )

      expect(stderr).toBe('')
      expect(testTree()).toMatchInlineSnapshot(`
        {
          "base.test.ts": {
            "base": "passed",
          },
          "first.test.ts": {
            "first": "passed",
          },
          "second.test.ts": {
            "second": "passed",
          },
        }
      `)
      expect(getChunkRequests(ctx!)).toMatchInlineSnapshot(`
        {
          "./base.js": 3,
          "./shared.js": 2,
        }
      `)
    },
  )

  test.for([{ isolate: true }, { isolate: false }])(
    'reruns tests with the latest code when isolate is $isolate',
    async ({ isolate }) => {
      const { fs, vitest } = await runInlineTests(
        {
          'src/value.ts': `export const value = 'initial'`,
          'src/lazy.ts': `export const lazy = 'initial'`,
          'src/unchanged.ts': `export const unchanged = 'unchanged'`,
          'first.test.ts': /* ts */ `
import { test } from 'vitest'
import { unchanged } from './src/unchanged'
import { value } from './src/value'

test('first', async () => {
  const { lazy } = await import('./src/lazy')
  console.log('first:', value, lazy, unchanged)
})
`,
          'second.test.ts': /* ts */ `
import { test } from 'vitest'
import { unchanged } from './src/unchanged'
import { value } from './src/value'

test('second', async () => {
  const { lazy } = await import('./src/lazy')
  console.log('second:', value, lazy, unchanged)
})
`,
        },
        { $viteConfig: bundled(), watch: true, isolate, reporters: ['default'] },
      )
      const getLogs = () => vitest.stdout.match(/(?:first|second): .+/g)?.sort()

      await vitest.waitForStdout('Waiting for file changes')
      expect(getLogs()).toEqual([
        'first: initial initial unchanged',
        'second: initial initial unchanged',
      ])

      // the last edit restores the code that was already transformed
      for (const value of ['edited', 'initial']) {
        vitest.resetOutput()
        fs.editFile('src/value.ts', () => `export const value = '${value}'`)
        await vitest.waitForStdout('Waiting for file changes')
        expect(getLogs()).toEqual([
          `first: ${value} initial unchanged`,
          `second: ${value} initial unchanged`,
        ])
      }

      for (const lazy of ['edited', 'initial']) {
        vitest.resetOutput()
        fs.editFile('src/lazy.ts', () => `export const lazy = '${lazy}'`)
        await vitest.waitForStdout('Waiting for file changes')
        expect(getLogs()).toEqual([
          `first: initial ${lazy} unchanged`,
          `second: initial ${lazy} unchanged`,
        ])
      }
      expect(vitest.stderr).toBe('')
    },
  )

  test('reports the position in a file that several tests import dynamically', async () => {
    const lazyTest = /* ts */ `
import { test } from 'vitest'

test('fails', async () => {
  const { fail } = await import('./src/lazy')
  fail()
})
`
    const { errorTree } = await runInlineTests(
      {
        'src/lazy.ts': /* ts */ `
interface Removed { value: number }

export function fail() {
  throw new Error('lazy')
}
`,
        'first.test.ts': lazyTest,
        'second.test.ts': lazyTest,
      },
      { $viteConfig: bundled() },
    )

    expect(errorTree({ stackTrace: true })).toMatchInlineSnapshot(`
      {
        "first.test.ts": {
          "fails": [
            "lazy
          at fail (src/lazy.ts:5:9)
          at first.test.ts:6:3",
          ],
        },
        "second.test.ts": {
          "fails": [
            "lazy
          at fail (src/lazy.ts:5:9)
          at second.test.ts:6:3",
          ],
        },
      }
    `)
  })

  test('imports external packages', async () => {
    const { stderr, testTree } = await runInlineTests(
      {
        'node_modules/dep/package.json':
          '{ "name": "dep", "type": "module", "main": "./index.js" }',
        'node_modules/dep/index.js': 'export const url = import.meta.url',
        'external.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { url } from 'dep'

test('static', () => {
  expect(url).toMatch(/dep\\/index\\.js$/)
})

test('dynamic', async () => {
  expect((await import('dep')).url).toBe(url)
})
`,
      },
      { $viteConfig: bundled() },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "external.test.ts": {
          "dynamic": "passed",
          "static": "passed",
        },
      }
    `)
  })
})
