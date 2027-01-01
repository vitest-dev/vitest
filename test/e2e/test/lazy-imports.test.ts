import type { TestModule, TestSuite } from 'vitest/node'
import { expect, onTestFinished, test } from 'vitest'
import { createVitest, rolldownVersion } from 'vitest/node'
import { runInlineTests, runVitest } from '#test-utils'

// the files of `src/` that ran in this worker
const evaluatedUtils = /* ts */ `
export function evaluated() {
  const modules = globalThis.__vitest_worker__.evaluatedModules.idToModuleMap
  return Array.from(modules.values())
    .filter((module) => module.evaluated && module.file.includes('/src/'))
    .map((module) => module.file.split('/src/')[1])
    .sort()
}
`

test.for(['threads', 'forks'])(
  'runs only the modules whose exports the test file uses (%s)',
  async (pool) => {
    const { stderr, testTree } = await runInlineTests({
      'vitest.config.js': {
        test: { pool, experimental: { syncModuleRunner: { lazyImports: true } } },
      },
      'src/a.ts': `export const a = 'a'`,
      'src/b.ts': `export function b() { return 'b' }`,
      'src/c.ts': `export default class C {}`,
      'src/index.ts': `export * from './a'\nexport * from './b'\nexport { default as C } from './c'`,
      'utils.ts': evaluatedUtils,
      'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import { b } from './src/index'
        import { evaluated } from './utils'

        test('reads an export', () => {
          expect(evaluated()).toEqual(['b.ts', 'index.ts'])
          expect(b()).toBe('b')
          expect(evaluated()).toEqual(['b.ts', 'index.ts'])
        })
      `,
    })
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "reads an export": "passed",
        },
      }
    `)
  },
)

test('modules with side effects run when they are imported', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/log.ts': `export const log: string[] = []`,
    'src/effect.ts': `import { log } from './log'\nlog.push('effect')`,
    'src/unused.ts': `import './effect'\nexport const unused = 'unused'`,
    'src/property.ts': `export const now = Date.now`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { log } from './src/log'
      import './src/unused'
      import './src/property'
      import { evaluated } from './utils'

      test('side effects', () => {
        expect(log).toEqual(['effect'])
        expect(evaluated()).toEqual(['effect.ts', 'log.ts', 'property.ts'])
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "side effects": "passed",
      },
    }
  `)
})

test('a module with top-level await runs in the order of ES modules', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/log.ts': `export const log: string[] = []`,
    'src/tla.ts': /* ts */ `
      import { log } from './log'
      log.push('tla:start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      log.push('tla:end')
      export const tla = 'tla'
    `,
    'src/sibling.ts': `import { log } from './log'\nlog.push('sibling')`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { log } from './src/log'
      import { tla } from './src/tla'
      import './src/sibling'

      test('order', async () => {
        expect(tla).toBe('tla')
        expect(log).toEqual(['tla:start', 'sibling', 'tla:end'])
        const dynamic = await import('./src/tla')
        expect(dynamic.tla).toBe('tla')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "order": "passed",
      },
    }
  `)
})

// like the example of the `import defer` proposal: `c` does not run, and `d` with
// top-level await and its import `e` run before the test file
test('a module that no code uses does not run when its graph has top-level await', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/log.ts': `globalThis.log = []`,
    'src/b.ts': `globalThis.log.push('b')`,
    'src/c.ts': `import { d } from './d'\nimport { f } from './f'\nexport const value = [d, f]`,
    'src/d.ts': /* ts */ `
      import './e'
      globalThis.log.push('d:start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      globalThis.log.push('d:end')
      export const d = 'd'
    `,
    'src/e.ts': `globalThis.log.push('e')`,
    'src/f.ts': `export const f = 'f'`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import './src/log'
      import './src/b'
      import './src/c'
      import { evaluated } from './utils'

      test('order', async () => {
        expect(globalThis.log).toEqual(['b', 'e', 'd:start', 'd:end'])
        expect(evaluated()).toEqual(['b.ts', 'd.ts', 'e.ts', 'log.ts'])
        const { value } = await import('./src/c')
        expect(value).toEqual(['d', 'f'])
        expect(evaluated()).toEqual(['b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'log.ts'])
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "order": "passed",
      },
    }
  `)
})

// Node evaluates an external with top-level await in `import()`, no module runs until it ends
test('a package with top-level await runs before the next import', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'node_modules/esm-tla/package.json': JSON.stringify({
      name: 'esm-tla',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/esm-tla/index.js': /* js */ `
      globalThis.log.push('package:start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      globalThis.log.push('package:end')
      export const ready = true
    `,
    'src/log.ts': `globalThis.log = []`,
    'src/before.ts': `globalThis.log.push('before')`,
    'src/uses-tla.ts': `import { ready } from 'esm-tla'\nexport const value = ready`,
    'src/after.ts': `globalThis.log.push('after')`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import './src/log'
      import './src/before'
      import { value } from './src/uses-tla'
      import './src/after'
      import { evaluated } from './utils'

      test('order', () => {
        expect(globalThis.log).toEqual(['before', 'package:start', 'package:end', 'after'])
        expect(evaluated()).toEqual(['after.ts', 'before.ts', 'log.ts', 'uses-tla.ts'])
        expect(value).toBe(true)
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "order": "passed",
      },
    }
  `)
})

// `require` finds the top-level await when `inner.ts` requests the package
test.for(['threads', 'vmThreads'] as const)(
  'the modules that import a package with top-level await run once (%s)',
  async (pool) => {
    const { stderr, testTree } = await runInlineTests(
      {
        'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
        'node_modules/esm-tla/package.json': JSON.stringify({
          name: 'esm-tla',
          type: 'module',
          exports: './index.js',
        }),
        'node_modules/esm-tla/index.js': `export { ready } from './deep.js'`,
        'node_modules/esm-tla/deep.js': /* js */ `
          globalThis.log.push('package:start')
          await new Promise((resolve) => setTimeout(resolve, 10))
          globalThis.log.push('package:end')
          export const ready = true
        `,
        'src/log.ts': `globalThis.log = []`,
        'src/first.ts': `globalThis.log.push('first')`,
        'src/inner.ts': /* ts */ `
          import './first'
          import { ready } from 'esm-tla'
          globalThis.log.push('inner')
          export const inner = ready
        `,
        'src/outer.ts': /* ts */ `
          import { inner } from './inner'
          globalThis.log.push('outer')
          export const outer = inner
        `,
        'src/last.ts': `globalThis.log.push('last')`,
        'src/mocked.ts': `export const mocked = 'original'`,
        'basic.test.ts': /* ts */ `
          import { expect, test } from 'vitest'
          import './src/log'
          import { outer } from './src/outer'
          import './src/last'

          // like ES modules, a module that does not wait for the package runs before the modules that wait
          test('order', () => {
            expect(globalThis.log).toEqual(['first', 'package:start', 'package:end', 'last', 'inner', 'outer'])
            expect(outer).toBe(true)
          })
        `,
        'mock.test.ts': /* ts */ `
          import { expect, test, vi } from 'vitest'
          import './src/log'
          import { outer } from './src/outer'
          import './src/last'
          import { mocked } from './src/mocked'

          vi.mock('./src/mocked', () => ({ mocked: 'mock' }))

          // the test file waits for each import after vi.mock
          test('order', () => {
            expect(globalThis.log).toEqual(['first', 'package:start', 'package:end', 'inner', 'outer', 'last'])
            expect([outer, mocked]).toEqual([true, 'mock'])
          })
        `,
      },
      { pool },
    )
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "order": "passed",
        },
        "mock.test.ts": {
          "order": "passed",
        },
      }
    `)
  },
)

test('plugins, package.json and the config mark modules without side effects', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.ts': /* ts */ `
      export default {
        plugins: [
          {
            name: 'side-effects',
            enforce: 'pre',
            async resolveId(id, importer) {
              if (id.endsWith('/hooked')) {
                const resolved = await this.resolve(id, importer, { skipSelf: true })
                return { ...resolved, moduleSideEffects: false }
              }
            },
          },
        ],
        test: {
          experimental: {
            syncModuleRunner: {
              lazyImports: {
                moduleSideEffects: (id) => (id.endsWith('/configured.ts') ? false : undefined),
              },
            },
          },
        },
      }
    `,
    'src/package/package.json': JSON.stringify({ sideEffects: false }),
    'src/package/registry.ts': `export const registry: string[] = []\nregistry.push('package')`,
    'src/configured.ts': `export const items: string[] = []\nitems.push('config')`,
    'src/hooked.ts': `export const hooks: string[] = []\nhooks.push('hook')`,
    'src/analyzed.ts': `export const effects: string[] = []\neffects.push('analysis')`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import './src/package/registry'
      import './src/configured'
      import './src/hooked'
      import './src/analyzed'
      import { evaluated } from './utils'

      test('unused', () => {
        expect(evaluated()).toEqual(['analyzed.ts'])
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "unused": "passed",
      },
    }
  `)
})

test('modules are evaluated once with isolate: false', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': {
      test: { isolate: false, experimental: { syncModuleRunner: { lazyImports: true } } },
    },
    'src/counter.ts': /* ts */ `
      globalThis.count = (globalThis.count ?? 0) + 1
      export const count = globalThis.count
    `,
    'src/lazy.ts': `export const lazy = 'lazy'`,
    'first.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { count } from './src/counter'

      test('first', () => {
        expect(count).toBe(1)
      })
    `,
    'second.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { count } from './src/counter'
      import { lazy } from './src/lazy'

      test('second', () => {
        expect(count).toBe(1)
        expect(lazy).toBe('lazy')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "first.test.ts": {
        "first": "passed",
      },
      "second.test.ts": {
        "second": "passed",
      },
    }
  `)
})

test.for(['vmThreads', 'vmForks'])(
  'the mocks of a test file do not change the modules of the next file in the worker (%s)',
  async (pool) => {
    const mockedTest = (factory: string) => /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { read as readEager } from './src/eager-reader'
      import { read as readLazy } from './src/lazy-reader'
      import { useOther } from './src/uses-other'

      vi.mock('./src/value', ${factory})

      test('mocked', () => {
        expect(readEager).toBe('mocked')
        expect(readLazy()).toBe('mocked')
        expect(useOther()).toBe('other')
      })
    `
    const { stderr, testTree } = await runInlineTests({
      'vitest.config.js': orderedFilesConfig(pool),
      'src/value.ts': `export const value = 'real'`,
      'src/eager-reader.ts': /* ts */ `
        import { value } from './value'
        globalThis.eagerValue = value
        export const read = value
      `,
      'src/lazy-reader.ts': `import { value } from './value'\nexport const read = () => value`,
      'src/other.ts': `export const other = 'other'`,
      'src/uses-other.ts': `import { other } from './other'\nexport const useOther = () => other`,
      '1-mocked.test.ts': mockedTest(`() => ({ value: 'mocked' })`),
      '2-real.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { read as readEager } from './src/eager-reader'
        import { read as readLazy } from './src/lazy-reader'

        vi.mock('./src/other', () => {
          globalThis.otherFactoryCalls = (globalThis.otherFactoryCalls ?? 0) + 1
          return { other: 'mocked' }
        })

        test('real', () => {
          expect(readEager).toBe('real')
          expect(globalThis.eagerValue).toBe('real')
          expect(readLazy()).toBe('real')
          expect(globalThis.otherFactoryCalls).toBeUndefined()
        })
      `,
      '3-mocked.test.ts': mockedTest(`async () => ({ value: 'mocked' })`),
    })
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-mocked.test.ts": {
          "mocked": "passed",
        },
        "2-real.test.ts": {
          "real": "passed",
        },
        "3-mocked.test.ts": {
          "mocked": "passed",
        },
      }
    `)
  },
)

test.for(['vmThreads', 'vmForks'])(
  'the next file in the worker loads the originals that the original of a mocked module imports (%s)',
  async (pool) => {
    const { stderr, testTree } = await runInlineTests({
      'vitest.config.js': orderedFilesConfig(pool),
      'src/inner.ts': `export const inner = 'real inner'`,
      'src/reader.ts': `import { inner } from './inner'\nexport const read = inner`,
      'src/outer.ts': /* ts */ `
        import { read } from './reader'
        globalThis.outerRead = read
        export const outer = 'real outer'
      `,
      'src/entry.ts': `import { outer } from './outer'\nexport const entry = outer`,
      '1-mocked.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { entry } from './src/entry'
        import { read } from './src/reader'

        vi.mock('./src/outer', () => ({ outer: 'mocked outer' }))
        vi.mock('./src/inner', () => ({ inner: 'mocked inner' }))

        test('mocked', () => {
          expect(entry).toBe('mocked outer')
          expect(read).toBe('mocked inner')
        })
      `,
      '2-real.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import { entry } from './src/entry'

        test('real', () => {
          expect(entry).toBe('real outer')
          expect(globalThis.outerRead).toBe('real inner')
        })
      `,
    })
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1-mocked.test.ts": {
          "mocked": "passed",
        },
        "2-real.test.ts": {
          "real": "passed",
        },
      }
    `)
  },
)

// one worker runs the files in the order of their names
function orderedFilesConfig(pool: string): string {
  return /* js */ `
    import { BaseSequencer } from 'vitest/node'

    export default {
      test: {
        pool: '${pool}',
        maxWorkers: 1,
        experimental: { syncModuleRunner: { lazyImports: true } },
        sequence: {
          sequencer: class extends BaseSequencer {
            async sort(files) {
              return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId))
            }
          },
        },
      },
    }
  `
}

test('a module that a factory replaces is not transformed', async () => {
  const { stderr, testTree, ctx } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/heavy.ts': `export const heavy = 'heavy'`,
    'src/a.ts': `import { heavy } from './heavy'\nexport const a = () => heavy`,
    'src/b.ts': `export const b = 'b'`,
    'src/index.ts': `export * from './a'\nexport * from './b'`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { a, b } from './src/index'
      import { evaluated } from './utils'

      vi.mock('./src/heavy', async () => ({ heavy: 'mocked' }))

      test('mocked', () => {
        expect(evaluated()).toEqual(['a.ts', 'b.ts', 'index.ts'])
        expect(b).toBe('b')
        expect(a()).toBe('mocked')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "mocked": "passed",
      },
    }
  `)
  const heavy = ctx!
    .getRootProject()
    .vite.environments.ssr.moduleGraph.getModulesByFile(`${ctx!.config.root}/src/heavy.ts`)
  // the factory replaces the module, so the server does not transform it
  expect(Array.from(heavy ?? [], (module) => module.transformResult)).toEqual([null])
})

test('vi.doMock applies to the imports after it', async () => {
  const { errorTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/dep.ts': `export const value = 'real'`,
    'src/sync.ts': `import { value } from './dep'\nexport const read = () => value`,
    'src/async.ts': `import { value } from './dep'\nexport const read = () => value`,
    'src/other.ts': `export const other = 'other'`,
    'sync.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { read } from './src/sync'

      test('sync factory', async () => {
        vi.doMock('./src/dep', () => ({ value: 'mocked' }))
        await import('./src/other')
        expect(read()).toBe('real')
        expect((await import('./src/dep')).value).toBe('mocked')
      })
    `,
    'async.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { read } from './src/async'

      test('async factory', async () => {
        vi.doMock('./src/dep', async () => ({ value: 'mocked' }))
        await import('./src/other')
        expect(read()).toBe('real')
        expect((await import('./src/dep')).value).toBe('mocked')
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "async.test.ts": {
        "async factory": "passed",
      },
      "sync.test.ts": {
        "sync factory": "passed",
      },
    }
  `)
})

test('a module imported before a helper with vi.mock runs before the mock', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'node_modules/router/package.json': JSON.stringify({
      name: 'router',
      type: 'module',
      sideEffects: false,
      exports: './index.js',
    }),
    'node_modules/router/index.js': `export function onRouteUpdate() { return 'real' }`,
    'src/mock-router.ts': /* ts */ `
      import { vi } from 'vitest'
      vi.mock('router', async () => ({ onRouteUpdate: () => 'mocked' }))
    `,
    'src/eager-before.ts': `import { onRouteUpdate } from 'router'\nexport const eagerBefore = onRouteUpdate()`,
    'src/lazy-before.ts': `import { onRouteUpdate } from 'router'\nexport const lazyBefore = () => onRouteUpdate()`,
    'src/wrapper.ts': /* ts */ `
      import { onRouteUpdate } from 'router'
      import './mock-router'
      export const wrapped = onRouteUpdate()
    `,
    'helper.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { eagerBefore } from './src/eager-before'
      import { lazyBefore } from './src/lazy-before'
      import './src/mock-router'

      test('modules before the helper', () => {
        expect(eagerBefore).toBe('real')
        expect(lazyBefore()).toBe('real')
      })
    `,
    'top-level.test.ts': /* ts */ `
      import { vi, expect, test } from 'vitest'
      import { lazyBefore } from './src/lazy-before'
      import './src/mock-router'

      vi.hoisted(() => {})
      const value = lazyBefore()

      test('the top-level code of the test file', () => {
        expect(value).toBe('real')
      })
    `,
    'wrapper.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { wrapped } from './src/wrapper'

      test('a module that imports the target before the helper', () => {
        expect(wrapped).toBe('mocked')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "helper.test.ts": {
        "modules before the helper": "passed",
      },
      "top-level.test.ts": {
        "the top-level code of the test file": "passed",
      },
      "wrapper.test.ts": {
        "a module that imports the target before the helper": "passed",
      },
    }
  `)
})

test('an error of a factory fails the test file that imports the mock', async () => {
  const { errorTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/dep.ts': `export const value = 'real'`,
    'src/lazy.ts': `import { value } from './dep'\nexport const read = () => value`,
    'src/mock-dep.ts': /* ts */ `
      import { vi } from 'vitest'
      vi.mock('./dep', async () => {
        throw new Error('factory failed')
      })
    `,
    'basic.test.ts': /* ts */ `
      import { test } from 'vitest'
      import './src/mock-dep'
      import { read } from './src/lazy'

      test('reads', () => {
        read()
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "__module_errors__": [
          "[vitest] There was an error when mocking a module. If you are using "vi.mock" factory, make sure there are no top level variables inside, since this call is hoisted to top of the file. Read more: https://vitest.dev/api/vi.html#vi-mock",
        ],
      },
    }
  `)
})

test('importOriginal.sync, vi.requireActual and vi.requireMock', async () => {
  const { errorTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/math.ts': `export function add(a: number, b: number) { return a + b }\nexport const name = 'math'`,
    'src/calc.ts': `import { add, name } from './math'\nexport const sum = (a: number, b: number) => name + ':' + add(a, b)`,
    'src/auto.ts': `export function double(a: number) { return a * 2 }`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { sum } from './src/calc'
      import * as auto from './src/auto'

      vi.mock('./src/math', (importOriginal) => {
        const original = importOriginal.sync<typeof import('./src/math')>()
        return { ...original, add: vi.fn(() => 0) }
      })

      test('sync original', () => {
        expect(sum(1, 2)).toBe('math:0')
        const actual = vi.requireActual<typeof import('./src/math')>('./src/math')
        expect(actual.add(1, 2)).toBe(3)
        expect(vi.isMockFunction(vi.requireMock<typeof import('./src/math')>('./src/math').add)).toBe(true)
      })

      test('sync automock', () => {
        const mocked = vi.requireMock<typeof auto>('./src/auto')
        expect(vi.isMockFunction(mocked.double)).toBe(true)
        expect(auto.double(2)).toBe(4)
        expect(vi.requireActual('./src/auto')).toBe(auto)
      })

      test('a module that does not exist', () => {
        vi.requireActual('./src/missing')
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "a module that does not exist": [
          "Failed to load url ./src/missing (resolved id: ./src/missing). Does the file exist?",
        ],
        "sync automock": "passed",
        "sync original": "passed",
      },
    }
  `)
})

test('vi.requireActual and vi.requireMock add a static path to the module graph', async () => {
  const { errorTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/math.ts': `export const add = (a: number, b: number) => a + b`,
    'src/calc.ts': `import { add } from './math'\nexport const sum = add`,
    'src/side.ts': `(globalThis as any).sideRuns = ((globalThis as any).sideRuns ?? 0) + 1\nexport const value = 'side'`,
    'src/auto.ts': `export function double(a: number) { return a * 2 }`,
    'src/other.ts': `export const name = 'other'`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { sum } from './src/calc'

      test('a module that the test file imports through another module', () => {
        expect(vi.requireActual<typeof import('./src/math')>('./src/math').add).toBe(sum)
      })

      test('a module that no file imports runs at the call', () => {
        expect((globalThis as any).sideRuns).toBeUndefined()
        expect(vi.requireActual<typeof import('./src/side')>('./src/side').value).toBe('side')
        expect((globalThis as any).sideRuns).toBe(1)
      })

      test('vi.requireMock of a module that no file imports', () => {
        const mocked = vi.requireMock<typeof import('./src/auto')>('./src/auto')
        expect(vi.isMockFunction(mocked.double)).toBe(true)
      })

      test('a path that is not a string literal', () => {
        const path = './src/other'
        vi.requireActual(path)
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "a module that no file imports runs at the call": "passed",
        "a module that the test file imports through another module": "passed",
        "a path that is not a string literal": [
          "[vitest] "./src/other" is not in the module graph of the test file, so "vi.requireActual" in "<root>/basic.test.ts" cannot return it. Use "vi.importActual" instead.",
        ],
        "vi.requireMock of a module that no file imports": "passed",
      },
    }
  `)
})

test('a sync original with top-level await shows how to load it', async () => {
  const { errorTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/tla.ts': `await Promise.resolve()\nexport const value = 'tla'`,
    'require-actual.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { value } from './src/tla'

      vi.mock('./src/tla', () => ({ ...vi.requireActual('./src/tla') }))

      test('reads the mock', () => {
        expect(value).toBe('tla')
      })
    `,
    'import-original.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { value } from './src/tla'

      vi.mock('./src/tla', (importOriginal) => importOriginal.sync())

      test('reads the mock', () => {
        expect(value).toBe('tla')
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "import-original.test.ts": {
        "__module_errors__": [
          "[vitest] "<root>/src/tla.ts" cannot run synchronously, because it or one of its imports has top-level await. Use "vi.importActual", "vi.importMock" or "await importOriginal()" in an async "vi.mock" factory instead.",
        ],
      },
      "require-actual.test.ts": {
        "__module_errors__": [
          "[vitest] "<root>/src/tla.ts" cannot run synchronously, because it or one of its imports has top-level await. Use "vi.importActual", "vi.importMock" or "await importOriginal()" in an async "vi.mock" factory instead.",
        ],
      },
    }
  `)
})

test('a sync read of a package with top-level await shows how to load it', async () => {
  const { errorTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'node_modules/esm-tla/package.json': JSON.stringify({
      name: 'esm-tla',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/esm-tla/index.js': `export const ready = await Promise.resolve(true)`,
    'node_modules/tla-pure/package.json': JSON.stringify({
      name: 'tla-pure',
      type: 'module',
      sideEffects: false,
      exports: './index.js',
    }),
    'node_modules/tla-pure/index.js': `export * from './inner.js'`,
    'node_modules/tla-pure/inner.js': `export const pure = await Promise.resolve('pure')`,
    'src/pure.ts': `import { pure } from 'tla-pure'\nexport function getPure() { return pure }`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import './src/pure'

      test('vi.requireActual', () => {
        vi.requireActual('esm-tla')
      })

      test('vi.importActual', async () => {
        const actual = await vi.importActual<typeof import('esm-tla')>('esm-tla')
        expect(actual.ready).toBe(true)
      })

      // no code of the module graph reads the name, so its file did not run at the import
      test('a name that the code does not read', async () => {
        const path = './src/pure'
        expect(() => vi.requireActual(path).getPure()).toThrow('cannot run synchronously')
        const actual = await vi.importActual<typeof import('./src/pure')>(path)
        expect(actual.getPure()).toBe('pure')
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "a name that the code does not read": "passed",
        "vi.importActual": "passed",
        "vi.requireActual": [
          "[vitest] "<root>/node_modules/esm-tla/index.js" cannot run synchronously, because it or one of its imports has top-level await. Use "vi.importActual", "vi.importMock" or "await importOriginal()" in an async "vi.mock" factory instead.",
        ],
      },
    }
  `)
})

test('sync mock APIs need syncModuleRunner', async () => {
  const { errorTree } = await runInlineTests({
    'src/math.ts': `export const name = 'math'`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'

      test('requireActual', () => {
        vi.requireActual('./src/math')
      })

      test('requireMock', () => {
        vi.requireMock('./src/math')
      })

      test('importOriginal.sync', async () => {
        vi.doMock('./src/math', (importOriginal) => importOriginal.sync())
        await import('./src/math')
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "importOriginal.sync": [
          "[vitest] There was an error when mocking a module. If you are using "vi.mock" factory, make sure there are no top level variables inside, since this call is hoisted to top of the file. Read more: https://vitest.dev/api/vi.html#vi-mock",
        ],
        "requireActual": [
          "[vitest] "vi.requireActual" is supported only with "experimental.syncModuleRunner".",
        ],
        "requireMock": [
          "[vitest] "vi.requireMock" is supported only with "experimental.syncModuleRunner".",
        ],
      },
    }
  `)
})

test('the transform finds the tests for preParse', async () => {
  const code = /* ts */ `
import { describe, test as check } from 'vitest'
import * as V from 'vitest'

describe('suite', () => {
  check('aliased', () => {})
  V.test.skip('namespace', () => {})
  check.each([1, 2])('each %s', () => {})
})
`
  const vitest = await createVitest(
    'test',
    {
      config: false,
      includeTaskLocation: true,
      experimental: { syncModuleRunner: { lazyImports: true } },
    },
    {
      plugins: [
        {
          name: 'lazy-imports-collect',
          load(id) {
            if (id === 'simple.test.ts') {
              return code
            }
          },
        },
      ],
    },
  )
  onTestFinished(() => vitest.close())
  const testModule = await vitest.experimental_parseSpecification(
    vitest.getRootProject().createSpecification('simple.test.ts'),
  )
  expect(testModule.moduleId).toBe('simple.test.ts')
  expect(tree(testModule)).toEqual({
    suite: {
      aliased: 'run 6:3',
      // the source map of esbuild in Vite 7 has another column
      'each %s': rolldownVersion ? 'run 8:21' : 'run 8:20',
      namespace: 'skip 7:3',
    },
  })
})

function tree(entity: TestModule | TestSuite): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const child of entity.children) {
    result[child.name] =
      child.type === 'suite'
        ? tree(child)
        : `${child.options.mode} ${child.location?.line}:${child.location?.column}`
  }
  return result
}

test.for([
  {
    name: 'the read is a side effect',
    lazyImports: true,
    expected: {
      'global.test.ts': { __module_errors__: ['missingGlobal is not defined'] },
      'property.test.ts': {
        __module_errors__: ["Cannot read properties of null (reading 'property')"],
      },
    },
  },
  {
    name: 'the read is not a side effect',
    lazyImports: { propertyReadSideEffects: false, unknownGlobalSideEffects: false },
    expected: {
      'global.test.ts': { runs: 'passed' },
      'property.test.ts': { runs: 'passed' },
    },
  },
] as const)(
  'a module that throws at a read and that no code uses ($name)',
  async ({ lazyImports, expected }) => {
    const { errorTree } = await runInlineTests({
      'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports } } } },
      'src/property.ts': `export const value = (null as any).property`,
      'src/global.ts': `export const value = missingGlobal`,
      'property.test.ts': /* ts */ `
        import { test } from 'vitest'
        import './src/property'

        test('runs', () => {})
      `,
      'global.test.ts': /* ts */ `
        import { test } from 'vitest'
        import './src/global'

        test('runs', () => {})
      `,
    })
    expect(errorTree()).toEqual(expected)
  },
)

test('a module that throws and that the test file uses fails the test file', async () => {
  const { errorTree } = await runInlineTests({
    'vitest.config.js': {
      test: {
        experimental: { syncModuleRunner: { lazyImports: { propertyReadSideEffects: false } } },
      },
    },
    'src/throws.ts': `export const value = (null as any).property`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { value } from './src/throws'

      test('reads', () => {
        expect(value).toBe(1)
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "__module_errors__": [
          "Cannot read properties of null (reading 'property')",
        ],
      },
    }
  `)
})

test('a dynamic import runs the module', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/lazy.ts': `export const lazy = 'lazy'`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { evaluated } from './utils'

      test('dynamic', async () => {
        expect(evaluated()).toEqual([])
        const ns = await import('./src/lazy')
        expect(evaluated()).toEqual(['lazy.ts'])
        expect(ns.lazy).toBe('lazy')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "dynamic": "passed",
      },
    }
  `)
})

test('a module runs after a test stubs the global URL', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/static.ts': `export function url() { return import.meta.url }`,
    'src/dynamic.ts': `export function url() { return import.meta.url }`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { afterEach, beforeEach, expect, test, vi } from 'vitest'
      import { url } from './src/static'
      import { evaluated } from './utils'

      const src = new URL('./src/', import.meta.url).href

      beforeEach(() => {
        vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:stub' })
      })

      afterEach(() => {
        vi.unstubAllGlobals()
      })

      test('reads import.meta.url', async () => {
        expect(evaluated()).toEqual(['static.ts'])
        expect(url()).toBe(src + 'static.ts')
        const dynamic = await import('./src/dynamic')
        expect(dynamic.url()).toBe(src + 'dynamic.ts')
        expect(evaluated()).toEqual(['dynamic.ts', 'static.ts'])
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "reads import.meta.url": "passed",
      },
    }
  `)
})

test.for([{ lazyImports: true }, true, false])(
  'static imports keep one graph after vi.resetModules (syncModuleRunner: %o)',
  async (syncModuleRunner) => {
    const { stderr, testTree } = await runInlineTests({
      'vitest.config.js': { test: { experimental: { syncModuleRunner } } },
      'src/registry.ts': /* ts */ `
        const handlers: Array<() => void> = []
        export function register(fn: () => void) { handlers.push(fn) }
        export function dispatch() { for (const fn of handlers) fn() }
      `,
      'src/user.ts': /* ts */ `
        import { register } from './registry'
        export function use(fn: () => void) { register(fn) }
      `,
      'basic.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { use } from './src/user'
        import { dispatch } from './src/registry'

        test('reset', () => {
          vi.resetModules()
        })

        test('static imports share one registry', () => {
          const fn = vi.fn()
          use(fn)
          dispatch()
          expect(fn).toHaveBeenCalledOnce()
        })

        test('import() gets a new registry', async () => {
          const user = await import('./src/user')
          const fn = vi.fn()
          user.use(fn)
          dispatch()
          expect(fn).not.toHaveBeenCalled()
          const registry = await import('./src/registry')
          registry.dispatch()
          expect(fn).toHaveBeenCalledOnce()
        })
      `,
    })
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "import() gets a new registry": "passed",
          "reset": "passed",
          "static imports share one registry": "passed",
        },
      }
    `)
  },
)

const sideEffectFiles = {
  'src/keep.ts': `export const keep: string[] = []\nkeep.push('keep')`,
  'src/drop.ts': `export const drop: string[] = []\ndrop.push('drop')`,
  'utils.ts': evaluatedUtils,
  'basic.test.ts': /* ts */ `
    import { expect, test } from 'vitest'
    import './src/keep'
    import './src/drop'
    import { evaluated } from './utils'

    test('evaluated', () => {
      expect(evaluated()).toEqual(globalThis.expectedEvaluated)
    })
  `,
}

test.for([
  { moduleSideEffects: ['src/keep.ts'], expected: ['keep.ts'] },
  { moduleSideEffects: false, expected: [] },
  { moduleSideEffects: true, expected: ['drop.ts', 'keep.ts'] },
])('moduleSideEffects: $moduleSideEffects', async ({ moduleSideEffects, expected }) => {
  const { stderr, testTree } = await runInlineTests(
    {
      ...sideEffectFiles,
      'vitest.config.js': {
        test: { experimental: { syncModuleRunner: { lazyImports: { moduleSideEffects } } } },
      },
      'setup.js': `globalThis.expectedEvaluated = ${JSON.stringify(expected)}`,
    },
    { setupFiles: ['./setup.js'] },
  )
  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.ts': { evaluated: 'passed' } })
})

test('sideEffects patterns in package.json and no-treeshake from a plugin', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.ts': /* ts */ `
      export default {
        plugins: [
          {
            name: 'no-treeshake',
            enforce: 'pre',
            async resolveId(id, importer) {
              if (id.endsWith('/forced')) {
                const resolved = await this.resolve(id, importer, { skipSelf: true })
                return { ...resolved, moduleSideEffects: 'no-treeshake' }
              }
            },
          },
        ],
        test: { experimental: { syncModuleRunner: { lazyImports: true } } },
      }
    `,
    'src/pkg/package.json': JSON.stringify({ sideEffects: ['*.css', './polyfill.ts'] }),
    'src/pkg/polyfill.ts': `export const polyfill: string[] = []\npolyfill.push('polyfill')`,
    'src/pkg/plain.ts': `export const plain: string[] = []\nplain.push('plain')`,
    'src/forced.ts': `export const forced = 'forced'`,
    'utils.ts': evaluatedUtils,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import './src/pkg/polyfill'
      import './src/pkg/plain'
      import './src/forced'
      import { evaluated } from './utils'

      test('evaluated', () => {
        expect(evaluated()).toEqual(['forced.ts', 'pkg/polyfill.ts'])
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "evaluated": "passed",
      },
    }
  `)
})

// without the flag, the module runs
const unusedCheck = {
  'src/unused.ts': `export const unused = 'unused'`,
  'utils.ts': evaluatedUtils,
  'basic.test.ts': /* ts */ `
    import { expect, test } from 'vitest'
    import './src/unused'
    import { evaluated } from './utils'

    test('unused', () => {
      expect(evaluated()).toEqual([])
    })
  `,
}

test('the flag works as a CLI option', async () => {
  const { stderr, testTree } = await runInlineTests(unusedCheck, {
    $cliOptions: { experimental: { syncModuleRunner: { lazyImports: true } } as any },
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "unused": "passed",
      },
    }
  `)
})

test('a project inherits the flag from the root config', async () => {
  const { stderr, testTree } = await runInlineTests({
    ...unusedCheck,
    'vitest.config.js': {
      test: {
        experimental: { syncModuleRunner: { lazyImports: true } },
        projects: [{ test: { name: 'child' } }],
      },
    },
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "unused": "passed",
      },
    }
  `)
})

test('a run with a warm fsModuleCache does not run a module that no code uses', async () => {
  const structure = {
    ...unusedCheck,
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
  }
  const first = await runInlineTests(structure, { fsModuleCache: true })
  expect(first.stderr).toBe('')
  const second = await runVitest({ root: first.root, fsModuleCache: true })
  expect(second.stderr).toBe('')
  expect(second.testTree()).toEqual(first.testTree())
  expect(second.testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "unused": "passed",
      },
    }
  `)
})

test('watch mode runs the edited lazy module', async () => {
  const { fs } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/value.ts': `export const value = 1`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { value } from './src/value'

      test('value', () => {
        expect(value).toBe(1)
      })
    `,
  })
  const { vitest } = await runVitest({ root: fs.root, watch: true })
  await vitest.waitForStdout('Tests  1 passed (1)')
  fs.editFile('src/value.ts', () => 'export const value = 2')
  await vitest.waitForStdout('RERUN')
  await vitest.waitForStdout('Tests  1 failed (1)')
})

const rewritePackages = {
  'node_modules/pure-lib/package.json': JSON.stringify({
    name: 'pure-lib',
    type: 'module',
    sideEffects: false,
    exports: './index.js',
  }),
  'node_modules/pure-lib/index.js': [
    `export * from './a.js'`,
    `export * from './b.js'`,
    `export { default as C } from './c/index.js'`,
    `export * as ns from './ns.js'`,
  ].join('\n'),
  'node_modules/pure-lib/a.js': `(globalThis.loaded ??= []).push('a')\nexport const a = 'a'`,
  'node_modules/pure-lib/b.js': `(globalThis.loaded ??= []).push('b')\nexport const b = 'b'`,
  'node_modules/pure-lib/c/index.js': `export { default } from './c.js'`,
  'node_modules/pure-lib/c/c.js': `(globalThis.loaded ??= []).push('c')\nexport default 'c'`,
  'node_modules/pure-lib/ns.js': `(globalThis.loaded ??= []).push('ns')\nexport const n = 'n'`,
  'node_modules/effect-lib/package.json': JSON.stringify({
    name: 'effect-lib',
    type: 'module',
    exports: './index.js',
  }),
  'node_modules/effect-lib/index.js': `export * from './a.js'\nexport * from './b.js'`,
  'node_modules/effect-lib/a.js': `(globalThis.loaded ??= []).push('effect a')\nexport const ea = 'a'`,
  'node_modules/effect-lib/b.js': `(globalThis.loaded ??= []).push('effect b')\nexport const eb = 'b'`,
}

test('imports from a package without side effects load only the files of the names that the code reads', async () => {
  const { stderr, testTree } = await runInlineTests({
    ...rewritePackages,
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/letters.ts': /* ts */ `
      import { a, b } from 'pure-lib'
      export function getA() { return a }
      export function getB() { return b }
    `,
    'src/more.ts': `import { b } from 'pure-lib'\nexport function getB() { return b }`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { C, ns } from 'pure-lib'
      import { ea } from 'effect-lib'
      import { getA } from './src/letters'

      test('providers', async () => {
        // the files run at the import declaration, in the order of its names
        expect(globalThis.loaded).toEqual(['c', 'ns', 'effect a', 'effect b', 'a'])
        expect([C, ns.n, ea, getA()]).toEqual(['c', 'n', 'a', 'a'])
        // the file of a name runs when code that reads the name is imported
        const more = await import('./src/more')
        expect(globalThis.loaded).toEqual(['c', 'ns', 'effect a', 'effect b', 'a', 'b'])
        expect(more.getB()).toBe('b')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "providers": "passed",
      },
    }
  `)
})

test.for([
  {
    name: 'styles that the entry does not import',
    sideEffects: ['*.css'],
    index: '',
    loaded: ['a'],
  },
  {
    name: 'a file that the entry does not import',
    sideEffects: ['./setup.js'],
    index: '',
    loaded: ['a'],
  },
  {
    name: 'a file that the entry imports',
    sideEffects: ['./setup.js'],
    index: `import './setup.js'`,
    loaded: ['setup', 'a', 'b', 'index'],
  },
  {
    name: 'a file that the entry exports',
    sideEffects: ['./setup.js'],
    index: `export * from './setup.js'`,
    loaded: ['setup', 'a', 'b', 'index'],
  },
  {
    name: 'a file that the entry imports by the name of the package',
    sideEffects: ['./setup.js'],
    index: `import 'lib/setup.js'`,
    loaded: ['setup', 'a', 'b', 'index'],
  },
  {
    // like in bundlers, a file that no code reads is not needed, and its imports are not needed too
    name: 'a file that only an unused file imports',
    sideEffects: ['./setup.js'],
    index: `export { c } from './c.js'`,
    loaded: ['a'],
  },
  {
    name: 'a file, and the entry imports another package',
    sideEffects: ['./setup.js'],
    index: `import 'polyfill'`,
    loaded: ['a'],
  },
  {
    name: 'the entry',
    sideEffects: ['./index.js'],
    index: '',
    loaded: ['a', 'b', 'index'],
  },
  {
    name: 'a file with an exported name',
    sideEffects: ['./b.js'],
    index: '',
    loaded: ['a', 'b', 'index'],
  },
])('"sideEffects" of a package lists $name', async ({ sideEffects, index, loaded }) => {
  const log = (name: string) => `(globalThis.loaded ??= []).push('${name}')\n`
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'node_modules/lib/package.json': JSON.stringify({
      name: 'lib',
      type: 'module',
      sideEffects,
      exports: { '.': './index.js', './setup.js': './setup.js' },
    }),
    'node_modules/polyfill/package.json': JSON.stringify({
      name: 'polyfill',
      type: 'module',
      sideEffects: true,
      exports: './index.js',
    }),
    'node_modules/polyfill/index.js': log('polyfill'),
    'node_modules/lib/c.js': `import './setup.js'\n${log('c')}export const c = 'c'`,
    'node_modules/lib/index.js': `${index}\nexport { a } from './a.js'\nexport { b } from './b.js'\n${log('index')}`,
    'node_modules/lib/setup.js': log('setup'),
    'node_modules/lib/a.js': `${log('a')}export const a = 'a'`,
    'node_modules/lib/b.js': `${log('b')}export const b = 'b'`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { a } from 'lib'

      test('loads', () => {
        expect(a).toBe('a')
        expect(globalThis.loaded).toEqual(${JSON.stringify(loaded)})
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.ts': { loads: 'passed' } })
})

test('a package without side effects exports the names that it imports', async () => {
  const { stderr, testTree } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'node_modules/pure-lib/package.json': JSON.stringify({
      name: 'pure-lib',
      type: 'module',
      sideEffects: false,
      exports: './index.js',
    }),
    'node_modules/pure-lib/index.js': [
      `import d from './d.js'`,
      `import { e as renamed } from './e.js'`,
      `import * as ns from './ns.js'`,
      `(globalThis.loaded ??= []).push('index')`,
      `export { d, renamed, ns }`,
      `export { default as wrapped } from './wrapped.js'`,
    ].join('\n'),
    'node_modules/pure-lib/d.js': `(globalThis.loaded ??= []).push('d')\nexport default 'd'`,
    'node_modules/pure-lib/e.js': `(globalThis.loaded ??= []).push('e')\nexport const e = 'e'`,
    'node_modules/pure-lib/ns.js': `(globalThis.loaded ??= []).push('ns')\nexport const n = 'n'`,
    'node_modules/pure-lib/wrapped.js': [
      `import d from './d.js'`,
      `(globalThis.loaded ??= []).push('wrapped')`,
      `export default d`,
    ].join('\n'),
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { d, renamed, ns, wrapped } from 'pure-lib'

      test('names', () => {
        expect([d, renamed, ns.n, wrapped]).toEqual(['d', 'e', 'n', 'd'])
        expect(globalThis.loaded).toEqual(['d', 'e', 'ns', 'wrapped'])
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "names": "passed",
      },
    }
  `)
})

test('a namespace import of a package without side effects loads the package entry', async () => {
  const { stderr, testTree } = await runInlineTests({
    ...rewritePackages,
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import * as lib from 'pure-lib'

      test('entry', () => {
        expect(globalThis.loaded).toEqual(['a', 'b', 'c', 'ns'])
        expect(lib.b).toBe('b')
      })
    `,
  })
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "entry": "passed",
      },
    }
  `)
})
