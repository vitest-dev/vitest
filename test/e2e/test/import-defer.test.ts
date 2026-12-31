import { expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests } from '#test-utils'

const pools = ['forks', 'threads', 'vmThreads'] as const

const files = {
  'package.json': JSON.stringify({ type: 'module' }),
  'log.ts': `export const log: string[] = []`,
  'dep.ts': /* ts */ `
    import { log } from './log'
    log.push('dep')
    export const value: number = 1
    export function getValue() { return value }
  `,
  'user.ts': /* ts */ `
    import defer * as dep from './dep'
    export const read = () => dep.value
  `,
  'node_modules/esm-package/package.json': JSON.stringify({
    name: 'esm-package',
    type: 'module',
    main: './index.js',
  }),
  'node_modules/esm-package/index.js': `globalThis.esmPackage = true\nexport const a = 1`,
  'node_modules/cjs-package/package.json': JSON.stringify({
    name: 'cjs-package',
    main: './index.js',
  }),
  'node_modules/cjs-package/index.js': `globalThis.cjsPackage = true\nexports.a = 1`,
}

async function run(tests: Record<string, string>, config: Record<string, unknown> = {}) {
  const { stderr, errorTree } = await runInlineTests(
    { ...files, ...tests },
    {
      ...config,
      experimental: { syncModuleRunner: { lazyImports: true } },
      // esbuild rejects the syntax for the default target
      $viteConfig: rolldownVersion ? {} : { esbuild: { supported: { 'import-defer': true } } },
    },
  )
  return { stderr, tree: errorTree() }
}

test.for(pools)('a deferred module runs when the code reads an export (%s)', async (pool) => {
  const { stderr, tree } = await run(
    {
      'async.ts': `import { log } from './log'\nawait 1\nlog.push('async')`,
      'imports-async.ts': `import './async'\nimport { log } from './log'\nlog.push('imports-async')\nexport const value = 2`,
      'throws.ts': `throw new Error('from the module')\nexport const value = 1`,
      'basic.test.ts': /* ts */ `
        import { inspect } from 'node:util'
        import { beforeEach, expect, test, vi } from 'vitest'
        import { log } from './log'
        import { read } from './user'
        import defer * as dep from './dep'
        import defer * as importsAsync from './imports-async'
        import defer * as throws from './throws'

        test('static import', () => {
          expect(log).toEqual(['async'])
          expect(String(dep[Symbol.toStringTag])).toBe('Deferred Module')
          expect(inspect(dep)).toBe('[Deferred Module]')
          expect(vi.isMockFunction(dep)).toBe(false)
          expect(log).toEqual(['async'])
          expect(read()).toBe(1)
          expect(dep.getValue()).toBe(1)
          expect(log).toEqual(['async', 'dep'])
          expect(Object.keys(dep)).toEqual(['getValue', 'value'])
          expect({ ...dep }).toEqual({ getValue: expect.any(Function), value: 1 })
          expect(inspect(dep)).toContain('value: 1')
        })

        test('async import in the graph', () => {
          expect(log).not.toContain('imports-async')
          expect(importsAsync.value).toBe(2)
          expect(log.at(-1)).toBe('imports-async')
        })

        test('module that throws', () => {
          expect(() => throws.value).toThrow('from the module')
          expect(() => throws.value).toThrow('from the module')
        })

        test('import.defer()', async () => {
          vi.resetModules()
          const { log } = await import('./log')
          const dep = await import.defer('./dep')
          expect(log).toEqual([])
          expect(dep.value).toBe(1)
          expect(log).toEqual(['dep'])
          expect(await import.defer('./dep')).toBe(dep)
        })

        test('vi.spyOn', () => {
          vi.spyOn(dep, 'getValue').mockReturnValue(5)
          expect(dep.getValue()).toBe(5)
          vi.restoreAllMocks()
          expect(dep.getValue()).toBe(1)
        })
      `,
    },
    { pool },
  )
  expect(stderr).toBe('')
  expect(tree).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "async import in the graph": "passed",
        "import.defer()": "passed",
        "module that throws": "passed",
        "static import": "passed",
        "vi.spyOn": "passed",
      },
    }
  `)
})

test.for(pools)('packages and built-in modules can be deferred (%s)', async (pool) => {
  const { stderr, tree } = await run(
    {
      'packages.test.ts': /* ts */ `
        import { expect, test } from 'vitest'
        import defer * as esm from 'esm-package'
        import defer * as cjs from 'cjs-package'
        import defer * as path from 'node:path'
        import vm from 'node:vm'

        // the vm pools load ES modules only with \`import()\` in older versions of Node.js
        const canRequireEsm = ${pool !== 'vmThreads'} || !!vm.SourceTextModule?.prototype.hasAsyncGraph

        test('esm', () => {
          expect(globalThis.esmPackage).toBe(canRequireEsm ? undefined : true)
          expect(esm.a).toBe(1)
          expect(globalThis.esmPackage).toBe(true)
        })
        test('cjs', async () => {
          expect(globalThis.cjsPackage).toBe(undefined)
          expect((await import.defer('cjs-package')).a).toBe(1)
          expect(cjs.a).toBe(1)
          expect(globalThis.cjsPackage).toBe(true)
        })
        test('built-in', () => expect(path.basename('a/b')).toBe('b'))
      `,
    },
    { pool },
  )
  expect(stderr).toBe('')
  expect(tree).toMatchInlineSnapshot(`
    {
      "packages.test.ts": {
        "built-in": "passed",
        "cjs": "passed",
        "esm": "passed",
      },
    }
  `)
})

test.for(pools)('a mock replaces a deferred module (%s)', async (pool) => {
  const { stderr, tree } = await run(
    {
      'factory.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import defer * as dep from './dep'
        import { read } from './user'
        import { log } from './log'
        vi.mock('./dep', async () => ({ value: 'mocked' }))
        test('factory', () => {
          expect([dep.value, read(), log]).toEqual(['mocked', 'mocked', []])
        })
      `,
      'automock.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import defer * as dep from './dep'
        vi.mock('./dep')
        test('automock', () => {
          expect(vi.isMockFunction(dep.getValue)).toBe(true)
          expect(dep.getValue()).toBe(undefined)
        })
      `,
      'nested.ts': `import { value } from './dep'\nexport const nested = value`,
      'nested.test.ts': /* ts */ `
        import { expect, test, vi } from 'vitest'
        import defer * as nested from './nested'
        vi.mock('./dep', async () => ({ value: 'mocked' }))
        test('mock in the graph', () => expect(nested.nested).toBe('mocked'))
      `,
    },
    { pool },
  )
  expect(stderr).toBe('')
  expect(tree).toMatchInlineSnapshot(`
    {
      "automock.test.ts": {
        "automock": "passed",
      },
      "factory.test.ts": {
        "factory": "passed",
      },
      "nested.test.ts": {
        "mock in the graph": "passed",
      },
    }
  `)
})

test('a lazy module that reads a deferred import when it runs is not lazy', async () => {
  const { stderr, tree } = await run({
    'reads.ts': `import defer * as dep from './dep'\nexport const value = dep.value`,
    'basic.test.ts': /* ts */ `
      import { expect, test } from 'vitest'
      import { value } from './reads'
      import { log } from './log'
      test('order', () => {
        expect(log).toEqual(['dep'])
        expect(value).toBe(1)
      })
    `,
  })
  expect(stderr).toBe('')
  expect(tree).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "order": "passed",
      },
    }
  `)
})
