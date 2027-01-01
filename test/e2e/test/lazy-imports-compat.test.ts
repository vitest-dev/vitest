import type { TestFsStructure } from '#test-utils'
import { expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests } from '#test-utils'

type InlineConfig = NonNullable<Parameters<typeof runInlineTests>[1]>

// the runner of Vite defines the expected results
async function runInBothModes(structure: TestFsStructure, config: InlineConfig = {}) {
  const run = async (syncModuleRunner: boolean | { lazyImports: boolean }) => {
    const result = await runInlineTests(structure, {
      ...config,
      experimental: { ...config.experimental, syncModuleRunner },
    })
    return { stderr: result.stderr, errors: result.errorTree(), tests: result.testTree() }
  }
  const lazy = await run({ lazyImports: true })
  const sync = await run(true)
  expect(sync.tests).toEqual(lazy.tests)
  expect(sync.errors).toEqual(lazy.errors)
  return { classic: await run(false), lazy }
}

test('import cycles', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/a.ts': `import { b } from './b'\nexport const a = 'a'\nexport function getB() { return b }`,
    'src/b.ts': /* ts */ `
      import { a, getB } from './a'
      function read() { try { return a } catch { return 'tdz' } }
      export const aSeenByB = read()
      export const b = 'b'
      export function callGetB() { return getB() }
    `,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { a, getB } from './src/a'
      import { callGetB } from './src/b'

      // a read before the module runs differs: see lazy-imports-esm.test.ts
      test('cycle', () => {
        expect(a).toBe('a')
        expect(getB()).toBe('b')
        expect(callGetB()).toBe('b')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('live bindings', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/counter.ts': `export let count = 0\nexport function increment() { count++ }`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { count, increment } from './src/counter'

      test('live', () => {
        expect(count).toBe(0)
        increment()
        expect(count).toBe(1)
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test.for(['threads', 'vmThreads'] as const)(
  'packages from node_modules and builtins (%s)',
  async (pool) => {
    const { classic, lazy } = await runInBothModes(
      {
        'node_modules/cjs-dep/package.json': JSON.stringify({ name: 'cjs-dep', main: 'index.js' }),
        'node_modules/cjs-dep/index.js': `module.exports = { named: 'named', fn: () => 'fn' }`,
        'node_modules/cjs-esmodule/package.json': JSON.stringify({
          name: 'cjs-esmodule',
          main: 'index.js',
        }),
        'node_modules/cjs-esmodule/index.js': `Object.defineProperty(exports, '__esModule', { value: true })\nexports.default = 'esm-default'\nexports.other = 'other'`,
        'node_modules/esm-dep/package.json': JSON.stringify({
          name: 'esm-dep',
          type: 'module',
          exports: './index.js',
        }),
        'node_modules/esm-dep/index.js': `export const value = 'esm'\nexport default 'esm-default'`,
        'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import cjs, { named } from 'cjs-dep'
      import esModule, { other } from 'cjs-esmodule'
      import esmDefault, { value } from 'esm-dep'
      import fs from 'node:fs'
      import { basename } from 'node:path'
      import * as os from 'os'

      test('packages', async () => {
        expect(cjs.fn()).toBe('fn')
        expect(named).toBe('named')
        expect(esModule).toBe('esm-default')
        expect(other).toBe('other')
        expect(esmDefault).toBe('esm-default')
        expect(value).toBe('esm')
        expect(typeof fs.readFileSync).toBe('function')
        expect(basename('a/b')).toBe('b')
        expect(typeof os.platform()).toBe('string')
        const dynamic = await import('cjs-dep')
        expect(dynamic.named).toBe('named')
      })
    `,
      },
      // the module loader follows the interop of rolldown by default
      { pool, deps: { interopDefault: true } },
    )
    expect(classic.stderr).toBe('')
    expect(lazy).toEqual(classic)
  },
)

test.for(['threads', 'vmThreads'] as const)('a package with top-level await (%s)', async (pool) => {
  const { classic, lazy } = await runInBothModes(
    {
      'node_modules/esm-tla/package.json': JSON.stringify({
        name: 'esm-tla',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/esm-tla/index.js': `export const ready = await Promise.resolve(true)`,
      'node_modules/esm-deep/package.json': JSON.stringify({
        name: 'esm-deep',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/esm-deep/index.js': `export { deep } from './inner.js'`,
      'node_modules/esm-deep/inner.js': `export const deep = await Promise.resolve('deep')`,
      'node_modules/esm-outer/package.json': JSON.stringify({
        name: 'esm-outer',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/esm-outer/index.js': `import { ready } from 'esm-tla'\nexport const outer = ready`,
      'node_modules/tla-pure/package.json': JSON.stringify({
        name: 'tla-pure',
        type: 'module',
        sideEffects: false,
        exports: './index.js',
      }),
      'node_modules/tla-pure/index.js': `export * from './inner.js'`,
      'node_modules/tla-pure/inner.js': `export const pure = await Promise.resolve('pure')`,
      'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { ready } from 'esm-tla'
      import { deep } from 'esm-deep'
      import { outer } from 'esm-outer'
      import { pure } from 'tla-pure'

      test('ready', () => {
        expect(ready).toBe(true)
        expect(deep).toBe('deep')
        expect(outer).toBe(true)
        expect(pure).toBe('pure')
      })
    `,
    },
    { pool },
  )
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('an import that cannot be resolved in a dependency', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/dep.ts': `import './missing'\nexport const dep = 1`,
    'basic.test.ts': /* ts */ `
      import { test } from 'vitest'
      import { dep } from './src/dep'

      test('dep', () => {
        dep
      })
    `,
  })
  expect(classic.errors).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "__module_errors__": [
          "Cannot find module './missing' imported from <root>/src/dep.ts",
        ],
      },
    }
  `)
  expect(lazy.errors).toEqual(classic.errors)
})

// the parser of Vite 7 has another message
test.skipIf(!rolldownVersion)('a syntax error in a dependency', async () => {
  const { errorTree, stderr } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'src/broken.js': `export const broken = ;`,
    'basic.test.ts': /* ts */ `
      import { test } from 'vitest'
      import { broken } from './src/broken.js'

      test('broken', () => {
        broken
      })
    `,
  })
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "__module_errors__": [
          "Unexpected token",
        ],
      },
    }
  `)
  expect(stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  basic.test.ts [ basic.test.ts ]
    SyntaxError: Unexpected token
      File: /src/broken.js:1:22
      1  |  export const broken = ;
         |                        ^
    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

    "
  `)
})

test('dynamic imports', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/counter.ts': `globalThis.loads = (globalThis.loads ?? 0) + 1\nexport const loads = globalThis.loads`,
    'src/a.ts': `import { loads } from './counter'\nexport const a = loads`,
    'src/b.ts': `import { loads } from './counter'\nexport const b = loads`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'

      test('dynamic', async () => {
        const [a, b] = await Promise.all([import('./src/a'), import('./src/b')])
        expect(a.a).toBe(1)
        expect(b.b).toBe(1)
        const name = './src/a'
        const again = await import(/* @vite-ignore */ name)
        expect(again).toBe(a)
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('vi.resetModules evaluates the modules again', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/state.ts': `export const state = { value: 0 }`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { state } from './src/state'

      test('reset', async () => {
        state.value = 1
        vi.resetModules()
        const fresh = await import('./src/state')
        expect(fresh.state.value).toBe(0)
        expect(fresh.state).not.toBe(state)
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('vi.hoisted and vi.spyOn on a namespace', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/utils.ts': `export function fn() { return 'real' }`,
    'src/caller.ts': `import { fn } from './utils'\nexport function callFn() { return fn() }`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import * as utils from './src/utils'
      import { callFn } from './src/caller'

      const { hoisted } = vi.hoisted(() => ({ hoisted: 42 }))

      test('spy', () => {
        expect(hoisted).toBe(42)
        vi.spyOn(utils, 'fn').mockReturnValue('spy')
        expect(callFn()).toBe('spy')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('JSON, CSS, import.meta and glob imports', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/data.json': JSON.stringify({ name: 'data', list: [1, 2] }),
    'src/style.css': `.a { color: red }`,
    'src/glob/one.ts': `export const one = 1`,
    'src/glob/two.ts': `export const two = 2`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import data, { name } from './src/data.json'
      import './src/style.css'

      test('assets', () => {
        expect(data.list).toEqual([1, 2])
        expect(name).toBe('data')
        expect(import.meta.env.MODE).toBe('test')
        expect(import.meta.url.endsWith('/basic.test.ts')).toBe(true)
        const modules = import.meta.glob('./src/glob/*.ts', { eager: true })
        expect(Object.keys(modules)).toEqual(['./src/glob/one.ts', './src/glob/two.ts'])
        expect(modules['./src/glob/one.ts']).toMatchObject({ one: 1 })
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('setup files with isolate: false', async () => {
  const structure = {
    'setup.ts': `import { register } from './src/registry'\nregister('setup')`,
    'src/registry.ts': `export const calls: string[] = ((globalThis as any).__calls ??= [])\nexport function register(name: string) { calls.push(name) }`,
    'first.test.ts': `import { expect, test } from 'vitest'\nimport { calls } from './src/registry'\ntest('first', () => { expect(calls).toContain('setup') })`,
    'second.test.ts': `import { expect, test } from 'vitest'\nimport { calls } from './src/registry'\ntest('second', () => { expect(calls).toContain('setup') })`,
  }
  const { classic, lazy } = await runInBothModes(structure, {
    setupFiles: ['./setup.ts'],
    isolate: false,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('globalSetup in TypeScript', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'global-setup.ts': /* ts */ `
        import type { TestProject } from 'vitest/node'
        import { helper } from './src/helper'

        export default function setup(project: TestProject) {
          project.provide('value' as never, helper() as never)
        }
      `,
      'src/helper.ts': `export const helper = (): string => 'from global setup'`,
      'basic.test.ts': /* ts */ `
        import { expect, inject, test } from 'vitest'

        test('inject', () => {
          expect(inject('value' as never)).toBe('from global setup')
        })
      `,
    },
    { globalSetup: './global-setup.ts' },
  )
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('an environment that runs in the client environment', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'client-env.ts': /* ts */ `
        export default {
          name: 'client-env',
          viteEnvironment: 'client',
          setup() {
            return { teardown() {} }
          },
        }
      `,
      'src/value.ts': `export const value = 1`,
      'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import { readFileSync } from 'node:fs'
        import { basename } from 'node:path'
        import { value } from './src/value'

        test('client', () => {
          expect(typeof readFileSync).toBe('function')
          expect(basename('a/b')).toBe('b')
          expect(value).toBe(1)
        })
      `,
    },
    { environment: './client-env.ts' },
  )
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('an environment in TypeScript that imports a module', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'custom-env.ts': /* ts */ `
        import { createValue } from './src/env-value'

        export default {
          name: 'custom-env',
          viteEnvironment: 'ssr',
          setup(global: any) {
            global.envValue = createValue()
            return {
              teardown() {
                delete global.envValue
              },
            }
          },
        }
      `,
      'src/env-value.ts': `export const createValue = (): string => 'from the environment'`,
      'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'

        test('environment', () => {
          expect((globalThis as any).envValue).toBe('from the environment')
        })
      `,
    },
    { environment: './custom-env.ts' },
  )
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "environment": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('a plugin that imports a module with the SSR runner', async () => {
  const { classic, lazy } = await runInBothModes({
    'vitest.config.js': /* js */ `
      import { isRunnableDevEnvironment } from 'vite'

      export default {
        plugins: [
          {
            name: 'load-routes',
            async configureServer(server) {
              const ssr = server.environments.ssr
              if (isRunnableDevEnvironment(ssr)) {
                const { routes } = await ssr.runner.import('./src/routes.ts')
                if (routes.join() !== '/,/about') {
                  throw new Error('routes were not loaded')
                }
              }
            },
          },
        ],
      }
    `,
    'src/routes.ts': `import { prefix } from './prefix'\nexport const routes: string[] = ['', 'about'].map((name) => prefix + name)`,
    'src/prefix.ts': `export const prefix = '/'`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { routes } from './src/routes'

      test('routes', () => {
        expect(routes).toEqual(['/', '/about'])
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "routes": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('vm pools', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'src/value.ts': `import { basename } from 'node:path'\nexport const value = basename('a/b')`,
      'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import { value } from './src/value'

        test('vm', () => {
          expect(value).toBe('b')
        })
      `,
    },
    { pool: 'vmThreads' },
  )
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('in-source tests', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'src/add.ts': /* ts */ `
        export function add(a: number, b: number) { return a + b }
        if (import.meta.vitest) {
          const { test, expect } = import.meta.vitest
          test('adds', () => {
            expect(add(1, 2)).toBe(3)
          })
        }
      `,
      'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import { add } from './src/add'

        test('imports', () => {
          expect(add(2, 2)).toBe(4)
        })
      `,
    },
    { includeSource: ['src/**/*.ts'] },
  )
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('in-source vi.mock and vi.hoisted', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'src/name.js': `export const getName = () => 'original'`,
      'src/b.js': /* js */ `
        import { getName } from './name.js'
        export const greet = () => 'hello, ' + getName()

        if (import.meta.vitest) {
          const { test, expect, vi } = import.meta.vitest
          const mocks = vi.hoisted(() => ({ getName: vi.fn(() => 'b') }))
          vi.mock('./name.js', () => mocks)
          test('b mocks name.js', () => {
            expect(greet()).toBe('hello, b')
            expect(mocks.getName).toHaveBeenCalledOnce()
          })
        }
      `,
      'src/a.js': /* js */ `
        import { greet } from './b.js'

        if (import.meta.vitest) {
          const { test, expect, vi } = import.meta.vitest
          vi.mock('./name.js', () => ({ getName: () => 'a' }))
          test('imported b does not mock name.js', () => {
            expect(greet()).toBe('hello, a')
          })
        }
      `,
    },
    { includeSource: ['src/*.js'] },
  )
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "src/a.js": {
        "imported b does not mock name.js": "passed",
      },
      "src/b.js": {
        "b mocks name.js": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('preParse applies .only across files', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'first.test.ts': `import { test } from 'vitest'\ntest.only('only', () => {})\ntest('other', () => {})`,
      'second.test.ts': `import { test } from 'vitest'\ntest('skipped', () => {})`,
    },
    { preParse: true, allowOnly: true },
  )
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "first.test.ts": {
        "only": "passed",
        "other": "skipped",
      },
      "second.test.ts": {
        "skipped": "skipped",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('top-level await in a dependency and in the test file', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/config.ts': `export const config = await Promise.resolve({ port: 1 })`,
    'src/service.ts': `import { config } from './config'\nexport function port() { return config.port }`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { port } from './src/service'

      const own = await Promise.resolve(2)

      test('await', () => {
        expect(port()).toBe(1)
        expect(own).toBe(2)
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('an error in a dependency at import', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/fails.ts': `export const value = 1\nthrow new Error('cannot import')`,
    'src/caller.ts': `export function fail(): never {\n  throw new Error('from a function')\n}`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { fail } from './src/caller'

      test('function', () => {
        fail()
      })

      test('dynamic', async () => {
        await expect(import('./src/fails')).rejects.toThrow('cannot import')
        await expect(import('./src/fails')).rejects.toThrow('cannot import')
      })
    `,
  })
  expect(classic.stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  basic.test.ts > function
    Error: from a function
     ❯ fail src/caller.ts:2:9
          1| export function fail(): never {
          2|   throw new Error('from a function')
           |         ^
          3| }
     ❯ basic.test.ts:6:9

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

    "
  `)
  expect(lazy).toEqual(classic)
})

test('modules that read globals run before fake timers and stubs', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/time.ts': `export const startedAt = Date.now()`,
    'src/env.ts': `export const mode = process.env.LAZY_IMPORTS_MODE`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { startedAt } from './src/time'
      import { mode } from './src/env'

      test('globals', () => {
        vi.useFakeTimers({ now: 0 })
        vi.stubEnv('LAZY_IMPORTS_MODE', 'stubbed')
        expect(startedAt).toBeGreaterThan(0)
        expect(mode).toBeUndefined()
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('an inlined CommonJS package', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'node_modules/cjs-inline/package.json': JSON.stringify({
        name: 'cjs-inline',
        main: 'index.js',
      }),
      'node_modules/cjs-inline/index.js': `const helper = require('./helper')\nmodule.exports = { value: helper.value + 1 }`,
      'node_modules/cjs-inline/helper.js': `exports.value = 1`,
      'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import pkg, { value } from 'cjs-inline'

        test('inline', () => {
          expect(pkg.value).toBe(2)
          expect(value).toBe(2)
        })
      `,
    },
    { server: { deps: { inline: ['cjs-inline'] } } },
  )
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('a package and the test share one copy of a package without side effects', async () => {
  const { classic, lazy } = await runInBothModes({
    'node_modules/pure-shared/package.json': JSON.stringify({
      name: 'pure-shared',
      type: 'module',
      sideEffects: false,
      exports: './index.js',
    }),
    'node_modules/pure-shared/index.js': `export const token = {}`,
    'node_modules/effect-user/package.json': JSON.stringify({
      name: 'effect-user',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/effect-user/index.js': `import { token } from 'pure-shared'\nexport const getToken = () => token`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { token } from 'pure-shared'
      import { getToken } from 'effect-user'

      test('one instance', () => {
        expect(getToken()).toBe(token)
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(lazy).toEqual(classic)
})

test('a factory of a deep import runs after the side effects before it', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/env.ts': `;(globalThis as any).API_URL = 'http://test'`,
    'src/client.ts': `export const url = (globalThis as any).API_URL\nexport function send() { return 'real' }`,
    'src/service.ts': /* ts */ `
      import './env'
      import { send, url } from './client'
      export const getUrl = () => url
      export const callSend = () => send()
    `,
    'async.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { callSend, getUrl } from './src/service'

      vi.mock('./src/client', async (importOriginal) => ({
        ...(await importOriginal<typeof import('./src/client')>()),
        send: () => 'mocked',
      }))

      test('async factory', () => {
        expect(getUrl()).toBe('http://test')
        expect(callSend()).toBe('mocked')
      })
    `,
    'sync.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { callSend, getUrl } from './src/service'

      vi.mock('./src/client', () => ({ url: 'factory', send: vi.fn(() => 'mocked') }))

      test('sync factory', () => {
        expect(getUrl()).toBe('factory')
        expect(callSend()).toBe('mocked')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "async.test.ts": {
        "async factory": "passed",
      },
      "sync.test.ts": {
        "sync factory": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('automock and spy: true', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/math.ts': /* ts */ `
      export function add(a: number, b: number) { return a + b }
      export class Counter { count = 0; increment() { return ++this.count } }
      export const config = { level: 1, nested: { fn: () => 'nested' } }
    `,
    'src/calc.ts': `import { add } from './math'\nexport const sum = (a: number, b: number) => add(a, b)`,
    'automock.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { sum } from './src/calc'
      import { add, config, Counter } from './src/math'

      vi.mock('./src/math')

      test('automock', () => {
        expect(vi.isMockFunction(add)).toBe(true)
        expect(sum(1, 2)).toBeUndefined()
        vi.mocked(add).mockReturnValue(10)
        expect(sum(1, 2)).toBe(10)
        expect(new Counter().increment()).toBeUndefined()
        expect(config.level).toBe(1)
        expect(config.nested.fn()).toBeUndefined()
      })
    `,
    'spy.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { sum } from './src/calc'
      import { add } from './src/math'

      vi.mock('./src/math', { spy: true })

      test('spy', () => {
        expect(sum(1, 2)).toBe(3)
        expect(add).toHaveBeenCalledWith(1, 2)
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "automock.test.ts": {
        "automock": "passed",
      },
      "spy.test.ts": {
        "spy": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('a __mocks__ file and its import of the original', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/api.ts': `export function fetchUser() { return 'real user' }\nexport const version = 'v1'`,
    'src/__mocks__/api.ts': /* ts */ `
      import { version } from '../api'
      export function fetchUser() { return 'mock user' }
      export { version }
    `,
    'src/profile.ts': `import { fetchUser, version } from './api'\nexport const profile = () => fetchUser() + ' ' + version`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { profile } from './src/profile'

      vi.mock('./src/api')

      test('redirect', () => {
        expect(profile()).toBe('mock user v1')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "redirect": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('vi.doMock and vi.doUnmock with dynamic imports', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/dep.ts': `export const value = 'real'`,
    'src/user.ts': `import { value } from './dep'\nexport const read = () => value`,
    'basic.test.ts': /* ts */ `
      import { beforeEach, expect, test, vi } from 'vitest'

      beforeEach(() => {
        vi.resetModules()
      })

      test('doMock', async () => {
        vi.doMock('./src/dep', () => ({ value: 'mocked' }))
        const { read } = await import('./src/user')
        expect(read()).toBe('mocked')
      })

      test('async factory', async () => {
        vi.doMock('./src/dep', async () => ({ value: 'async' }))
        const { read } = await import('./src/user')
        expect(read()).toBe('async')
      })

      test('doUnmock', async () => {
        vi.doMock('./src/dep', () => ({ value: 'mocked' }))
        vi.doUnmock('./src/dep')
        const { read } = await import('./src/user')
        expect(read()).toBe('real')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "async factory": "passed",
        "doMock": "passed",
        "doUnmock": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('mocks in a setup file and vi.unmock in the test file', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'setup.ts': /* ts */ `
        import { vi } from 'vitest'
        vi.mock('./src/logger', () => ({ log: () => 'setup mock' }))
      `,
      'src/logger.ts': `export const log = () => 'real'`,
      'src/app.ts': `import { log } from './logger'\nexport const run = () => log()`,
      'mocked.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import { run } from './src/app'

        test('mocked', () => {
          expect(run()).toBe('setup mock')
        })
      `,
      'unmocked.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { run } from './src/app'

        vi.unmock('./src/logger')

        test('unmocked', () => {
          expect(run()).toBe('real')
        })
      `,
    },
    { setupFiles: ['./setup.ts'] },
  )
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "mocked.test.ts": {
        "mocked": "passed",
      },
      "unmocked.test.ts": {
        "unmocked": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test.for(['threads', 'vmThreads'] as const)(
  'vi.mock in an imported module applies to the modules after it (%s)',
  async (pool) => {
    const { classic, lazy } = await runInBothModes(
      {
        'node_modules/router/package.json': JSON.stringify({
          name: 'router',
          type: 'module',
          sideEffects: false,
          exports: './index.js',
        }),
        'node_modules/router/index.js': /* js */ `
          export function createRouter() { return 'router' }
          export function onRouteUpdate() { return 'real' }
        `,
        'src/format.ts': `export function format(value: string) { return 'real ' + value }`,
        'src/mock-router.ts': /* ts */ `
          import { vi } from 'vitest'

          vi.mock('router', async () => ({
            ...(await vi.importActual<typeof import('router')>('router')),
            onRouteUpdate: vi.fn(() => 'mocked'),
          }))
          vi.mock('./format', () => ({ format: (value: string) => 'mocked ' + value }))
        `,
        'src/render.ts': `import { createRouter } from 'router'\nexport const render = () => createRouter()`,
        'src/page.ts': /* ts */ `
          import { onRouteUpdate } from 'router'
          import { format } from './format'
          export const page = () => [onRouteUpdate(), format('page')]
        `,
        'src/pages.ts': `export * from './page'`,
        'src/register.ts': /* ts */ `
          import { onRouteUpdate } from 'router'
          import { format } from './format'
          ;(globalThis as any).registered = [onRouteUpdate(), format('register')]
        `,
        'src/registry.ts': `import './register'\nexport const readRegistered = () => (globalThis as any).registered`,
        'basic.test.ts': /* ts */ `
          import { expect, test } from 'vitest'
          import { render } from './src/render'
          import './src/mock-router'
          import { page } from './src/pages'
          import { readRegistered } from './src/registry'

          test('mocks', () => {
            expect(render()).toBe('router')
            expect(page()).toEqual(['mocked', 'mocked page'])
            expect(readRegistered()).toEqual(['mocked', 'mocked register'])
          })
        `,
      },
      { pool },
    )
    expect(classic.stderr).toBe('')
    expect(classic.tests).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "mocks": "passed",
        },
      }
    `)
    expect(lazy).toEqual(classic)
  },
)

test('dynamic imports of a module while a factory of its import runs', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/format.ts': `export const format = (value: string) => 'real ' + value`,
    'src/page.ts': /* ts */ `
      import { format } from './format'
      export default 'page'
      export const title = () => format('title')
    `,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'

      vi.mock('./src/format', async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        return { format: (value: string) => 'mocked ' + value }
      })

      test('lazy routes', async () => {
        const load = () => import('./src/page').then((page) => [page.default, page.title()])
        expect(await Promise.all([load(), load()])).toEqual([
          ['page', 'mocked title'],
          ['page', 'mocked title'],
        ])
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "lazy routes": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('automock, __mocks__, spy: true and vi.unmock in an imported module', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'setup.ts': /* ts */ `
        import { vi } from 'vitest'
        vi.mock('./src/config', () => ({ level: 'setup' }))
      `,
      'src/api.ts': `export function fetchUser() { return 'real user' }`,
      'src/__mocks__/api.ts': `export function fetchUser() { return 'mock user' }`,
      'src/math.ts': `export function add(a: number, b: number) { return a + b }`,
      'src/log.ts': `export function log(value: string) { return value }`,
      'src/config.ts': `export const level = 'real'`,
      'src/mocks.ts': /* ts */ `
        import { vi } from 'vitest'

        vi.mock('./api')
        vi.mock('./math')
        vi.mock('./log', { spy: true })
        vi.unmock('./config')
      `,
      'src/report.ts': /* ts */ `
        import { fetchUser } from './api'
        import { add } from './math'
        import { log } from './log'
        import { level } from './config'
        export const report = () => [fetchUser(), add(1, 2), log('log'), level]
      `,
      'basic.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import './src/mocks'
        import { report } from './src/report'
        import { log } from './src/log'

        test('mocks', () => {
          expect(report()).toEqual(['mock user', undefined, 'log', 'real'])
          expect(log).toHaveBeenCalledWith('log')
        })
      `,
    },
    { setupFiles: ['./setup.ts'] },
  )
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "mocks": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('vi.importActual and vi.importMock', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/math.ts': `export function add(a: number, b: number) { return a + b }`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import * as math from './src/math'

      vi.mock('./src/math', () => ({ add: () => 0 }))

      test('actual', async () => {
        expect(math.add(1, 2)).toBe(0)
        const actual = await vi.importActual<typeof math>('./src/math')
        expect(actual.add(1, 2)).toBe(3)
        expect(await vi.importActual('./src/math')).toBe(actual)
      })

      test('mock', async () => {
        const mocked = await vi.importMock<typeof math>('./src/math')
        expect(mocked).toBe(math)
      })
    `,
    'auto.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import * as math from './src/math'

      test('automock', async () => {
        const mocked = await vi.importMock<typeof math>('./src/math')
        expect(vi.isMockFunction(mocked.add)).toBe(true)
        expect(math.add(1, 2)).toBe(3)
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "auto.test.ts": {
        "automock": "passed",
      },
      "basic.test.ts": {
        "actual": "passed",
        "mock": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('mocks of packages, builtins and modules that do not exist', async () => {
  const { classic, lazy } = await runInBothModes({
    'node_modules/esm-dep/package.json': JSON.stringify({
      name: 'esm-dep',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/esm-dep/index.js': `export const value = 'esm'`,
    'node_modules/pure-dep/package.json': JSON.stringify({
      name: 'pure-dep',
      type: 'module',
      sideEffects: false,
      exports: './index.js',
    }),
    'node_modules/pure-dep/index.js': `export { a } from './a.js'\nexport { b } from './b.js'`,
    'node_modules/pure-dep/a.js': `export const a = 'a'`,
    'node_modules/pure-dep/b.js': `export const b = 'b'`,
    'src/uses.ts': /* ts */ `
      import { value } from 'esm-dep'
      import { a } from 'pure-dep'
      import { readFileSync } from 'node:fs'
      import { join } from 'path'
      import { window } from 'vscode'
      export const read = () => [value, a, readFileSync('x'), join('a', 'b'), window.title]
    `,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { read } from './src/uses'

      vi.mock('esm-dep', () => ({ value: 'mocked esm' }))
      vi.mock('pure-dep', async (importOriginal) => ({ ...(await importOriginal<object>()), a: 'mocked a' }))
      vi.mock('node:fs', () => ({ readFileSync: () => 'mocked fs' }))
      vi.mock('path')
      vi.mock('vscode', () => ({ window: { title: 'mocked vscode' } }))

      test('externals', () => {
        expect(read()).toEqual(['mocked esm', 'mocked a', 'mocked fs', undefined, 'mocked vscode'])
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "externals": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('a factory that imports the module that it mocks', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/a.ts': `export const a = 'a'\nexport const other = 'other'`,
    'src/wrap.ts': `import { a } from './a'\nexport const wrapped = '[' + a + ']'`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { a, other } from './src/a'

      vi.mock('./src/a', async () => {
        const { wrapped } = await import('./src/wrap')
        const actual = await vi.importActual<typeof import('./src/a')>('./src/a')
        return { ...actual, a: wrapped }
      })

      test('self import', () => {
        expect(a).toBe('[a]')
        expect(other).toBe('other')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "self import": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('a factory that imports its original in an import cycle', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/module-1.ts': `import './module-2'\nexport const one = 'one'`,
    'src/module-2.ts': `import './module-3'\nexport const two = 'two'`,
    'src/module-3.ts': `import './module-1'\nexport const three = 'three'`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { one } from './src/module-1'

      vi.mock('./src/module-2', async (importOriginal) => {
        const original = await importOriginal<typeof import('./src/module-2')>()
        return { two: 'mocked ' + original.two }
      })

      test('cycle', () => {
        expect(one).toBe('one')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "cycle": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('a factory replaces a module that cannot be transformed', async () => {
  const { classic, lazy } = await runInBothModes({
    'src/broken.ts': `export const value = (`,
    'src/user.ts': `import { value } from './broken'\nexport const read = () => value`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import { read } from './src/user'

      vi.mock('./src/broken', () => ({ value: 'mocked' }))

      test('replaced', () => {
        expect(read()).toBe('mocked')
      })
    `,
  })
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "replaced": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})

test('mocks with isolate: false', async () => {
  const { classic, lazy } = await runInBothModes(
    {
      'src/dep.ts': `export const value = 'real'`,
      'src/user.ts': `import { value } from './dep'\nexport const read = () => value`,
      'first.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { read } from './src/user'

        vi.mock('./src/dep', () => ({ value: 'first' }))

        test('first', () => {
          expect(read()).toBe('first')
        })
      `,
      'second.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import { value } from './src/dep'

        test('second', () => {
          expect(value).toBe('real')
        })
      `,
    },
    { isolate: false },
  )
  expect(classic.stderr).toBe('')
  expect(classic.tests).toMatchInlineSnapshot(`
    {
      "first.test.ts": {
        "first": "passed",
      },
      "second.test.ts": {
        "second": "passed",
      },
    }
  `)
  expect(lazy).toEqual(classic)
})
