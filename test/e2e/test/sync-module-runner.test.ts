import { expect, test } from 'vitest'
import { runInlineTests, runVitestCli } from '#test-utils'

const files = {
  'package.json': JSON.stringify({ type: 'module', sideEffects: false }),
  'pure.ts': `export const pure = 1`,
  'actual.ts': `export const actual = 1`,
  'uses-pure.ts': `export { pure } from './pure'\nexport const other = 2`,
  'node_modules/package/package.json': JSON.stringify({
    name: 'package',
    type: 'module',
    sideEffects: false,
    main: './index.js',
  }),
  'node_modules/package/index.js': `export * from './a.js'\nexport * from './b.js'`,
  'node_modules/package/a.js': `(globalThis.loaded ??= []).push('a')\nexport const a = 'a'`,
  'node_modules/package/b.js': `(globalThis.loaded ??= []).push('b')\nexport const b = 'b'`,
  'basic.test.ts': /* ts */ `
    import { expect, inject, test, vi } from 'vitest'
    import { a } from 'package'
    import { other } from './uses-pure'
    import './actual'

    test('result', () => {
      let sync = true
      try {
        vi.requireActual('./actual')
      } catch {
        sync = false
      }
      expect({ other, a, sync, loaded: (globalThis as any).loaded }).toEqual(inject('expected' as never))
    })
  `,
}

test.for([
  { name: 'true', syncModuleRunner: true, sync: true, lazy: false },
  { name: 'an object', syncModuleRunner: {}, sync: true, lazy: false },
  { name: 'lazyImports', syncModuleRunner: { lazyImports: true }, sync: true, lazy: true },
  {
    name: 'enabled: false',
    syncModuleRunner: { enabled: false, lazyImports: true },
    sync: false,
    lazy: false,
  },
  { name: 'false', syncModuleRunner: false, sync: false, lazy: false },
])('syncModuleRunner: $name', async ({ syncModuleRunner, sync, lazy }) => {
  const { stderr, errorTree, ctx } = await runInlineTests(files, {
    experimental: { syncModuleRunner },
    provide: {
      expected: { other: 2, a: 'a', sync, loaded: lazy ? ['a'] : ['a', 'b'] },
    } as never,
  })
  expect(stderr).toBe('')
  expect(errorTree()).toEqual({ 'basic.test.ts': { result: 'passed' } })
  const transformed = Array.from(
    ctx!.vite.environments.ssr.moduleGraph.getModulesByFile(`${ctx!.config.root}/pure.ts`) ?? [],
  ).some((node) => node.transformResult)
  expect(transformed).toBe(!lazy)
})

test('a project can turn the runner of the root off', async () => {
  const { stderr, errorTree } = await runInlineTests({
    'vitest.config.js': {
      test: {
        experimental: { syncModuleRunner: { lazyImports: true } },
        projects: [
          { extends: true, test: { name: 'on' } },
          {
            extends: true,
            test: { name: 'off', experimental: { syncModuleRunner: { enabled: false } } },
          },
        ],
      },
    },
    'dep.ts': `export const value = 1`,
    'basic.test.ts': /* ts */ `
      import { expect, test, vi } from 'vitest'
      import './dep'
      test('requireActual', () => {
        expect(vi.requireActual('./dep')).toEqual(expect.objectContaining({ value: 1 }))
      })
    `,
  })
  expect(stderr).toContain('is supported only with "experimental.syncModuleRunner"')
  expect(errorTree({ project: true })).toMatchInlineSnapshot(`
    {
      "off": {
        "basic.test.ts": {
          "requireActual": [
            "[vitest] "vi.requireActual" is supported only with "experimental.syncModuleRunner".",
          ],
        },
      },
      "on": {
        "basic.test.ts": {
          "requireActual": "passed",
        },
      },
    }
  `)
})

test.for([
  { flags: [], enabled: true },
  { flags: ['--experimental.syncModuleRunner.enabled=false'], enabled: false },
  { flags: ['--no-experimental.syncModuleRunner'], enabled: false },
  { config: 'plain.config.js', flags: [], enabled: false },
  { config: 'plain.config.js', flags: ['--experimental.syncModuleRunner'], enabled: true },
  {
    config: 'plain.config.js',
    flags: ['--experimental.syncModuleRunner.lazyImports'],
    enabled: true,
  },
])('CLI options $flags with $config', async ({ config = 'vitest.config.js', flags, enabled }) => {
  const { root } = await runInlineTests({
    'vitest.config.js': { test: { experimental: { syncModuleRunner: { lazyImports: true } } } },
    'plain.config.js': {},
    'dep.ts': `export const value = 1`,
    'basic.test.ts': /* ts */ `
      import { test, vi } from 'vitest'
      import './dep'
      test('requireActual', () => {
        vi.requireActual('./dep')
      })
    `,
  })
  const { exitCode } = await runVitestCli('run', '--root', root, '--config', config, ...flags)
  expect(exitCode).toBe(enabled ? 0 : 1)
})

test.for(['forks', 'vmThreads'] as const)('module namespaces (%s)', async (pool) => {
  const { stderr, errorTree } = await runInlineTests(
    {
      'package.json': JSON.stringify({ type: 'module' }),
      'dep.js': `export let count = 0\nexport function increment() { return ++count }`,
      'user.js': `import { increment } from './dep.js'\nexport const callIncrement = () => increment()`,
      'mocked.js': `export function fn() { return 'original' }\nexport const value = 1`,
      'namespace.test.js': /* js */ `
        import { inspect } from 'node:util'
        import { expect, test, vi } from 'vitest'
        import { count, increment } from './dep.js'
        import * as ns from './dep.js'
        import { callIncrement } from './user.js'

        test('live bindings', () => {
          increment()
          expect([count, ns.count]).toEqual([1, 1])
          expect(inspect(ns)).toBe('[Module: null prototype] { count: 1, increment: [Function: increment] }')
          expect({ ...ns }).toEqual({ count: 1, increment })
        })
        test('one namespace', async () => {
          expect(await import('./dep.js')).toBe(ns)
          expect(await vi.importActual('./dep.js')).toBe(ns)
          expect(vi.requireActual('./dep.js')).toBe(ns)
          expect(import('./dep.js')).toBeInstanceOf(Promise)
        })
        test('no changes', () => {
          expect(() => { ns.count = 2 }).toThrow(TypeError)
          expect(() => { delete ns.count }).toThrow(TypeError)
          expect(() => Object.defineProperty(ns, 'count', { value: 2 })).toThrow(TypeError)
        })
        test('vi.spyOn', async () => {
          const original = increment
          const spy = vi.spyOn(ns, 'increment').mockReturnValue('spy')
          expect([ns.increment(), increment(), callIncrement()]).toEqual(['spy', 'spy', 'spy'])
          expect((await import('./dep.js')).increment()).toBe('spy')
          expect(spy).toHaveBeenCalledTimes(4)
          expect(vi.isMockFunction(ns.increment)).toBe(true)
          vi.restoreAllMocks()
          expect(ns.increment).toBe(original)
          vi.spyOn(ns, 'count', 'get').mockReturnValue(10)
          expect(count).toBe(10)
          vi.restoreAllMocks()
          expect(count).toBe(1)
        })
      `,
      'mock.test.js': /* js */ `
        import { expect, test, vi } from 'vitest'
        import { fn, value } from './mocked.js'
        import * as ns from './mocked.js'
        import * as dep from './dep.js'
        vi.mock('./mocked.js', async (importOriginal) => ({ ...(await importOriginal()), fn: vi.fn(() => 'mocked') }))
        vi.mock('./dep.js', { spy: true })
        test('vi.mock', () => {
          expect([fn(), ns.fn(), value]).toEqual(['mocked', 'mocked', 1])
          expect(dep.increment()).toBe(1)
          expect(dep.increment).toHaveBeenCalledOnce()
        })
      `,
    },
    { pool, experimental: { syncModuleRunner: true } },
  )
  expect(stderr).toBe('')
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "mock.test.js": {
        "vi.mock": "passed",
      },
      "namespace.test.js": {
        "live bindings": "passed",
        "no changes": "passed",
        "one namespace": "passed",
        "vi.spyOn": "passed",
      },
    }
  `)
})
