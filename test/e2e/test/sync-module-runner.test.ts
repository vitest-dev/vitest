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
