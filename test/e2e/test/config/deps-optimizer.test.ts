import { expect, test } from 'vitest'
import { resolveTestConfig, runInlineTests } from '../../../test-utils'

test('deps.optimizer.web is deprecated in favour of deps.optimizer.client', async () => {
  const { stderr } = await runInlineTests(
    { 'basic.test.ts': 'test("passes", () => {})' },
    {
      deps: {
        optimizer: {
          web: { enabled: true },
        },
      },
    },
  )
  expect(stderr).toContain('`deps.optimizer.web` is deprecated')
  expect(stderr).toContain('Use `deps.optimizer.client` instead')
})

test('deps.optimizer.client is not deprecated', async () => {
  const { stderr } = await runInlineTests(
    { 'basic.test.ts': 'test("passes", () => {})' },
    {
      deps: {
        optimizer: {
          client: { enabled: false },
        },
      },
    },
  )
  expect(stderr).not.toContain('`deps.optimizer.web` is deprecated')
})

test('deps.optimizer.web is deprecated only without a `web` environment', async () => {
  // `deps.optimizer` is keyed by Vite environment name, so `web` is a valid key
  // when the user declares that environment themselves - only the Vitest 3
  // alias for `client` is silently ignored
  const web = { enabled: true }

  const withoutEnvironment = await resolveTestConfig({
    deps: {
      optimizer: { web },
    },
  })
  expect(withoutEnvironment.stderr).toContain('`deps.optimizer.web` is deprecated')

  const withEnvironment = await resolveTestConfig({
    deps: {
      optimizer: { web },
    },
    $viteConfig: {
      environments: {
        web: {},
      },
    },
  })
  expect(withEnvironment.stderr).not.toContain('`deps.optimizer.web` is deprecated')
})

test('optimizer preserves export * from deps with CJS main and ESM module field', async () => {
  const { stdout, errorTree } = await runInlineTests(
    {
      'node_modules/lib-b/package.json': JSON.stringify({
        name: 'lib-b',
        main: 'dist/index.cjs',
        module: 'dist/index.mjs',
      }),
      'node_modules/lib-b/dist/index.cjs':
        'exports.screen = "screen"; exports.waitFor = "waitFor";',
      'node_modules/lib-b/dist/index.mjs':
        'export const screen = "screen"; export const waitFor = "waitFor";',
      'node_modules/lib-a/package.json': JSON.stringify({
        name: 'lib-a',
        main: 'index.mjs',
        type: 'module',
      }),
      'node_modules/lib-a/index.mjs': 'export const render = "render"; export * from "lib-b";',
      'basic.test.ts': `
        import * as libA from 'lib-a'
        import { expect, test } from 'vitest'
        test('re-exports', () => {
          expect(Object.keys(libA).sort()).toEqual(['render', 'screen', 'waitFor'])
        })
      `,
    },
    {
      deps: {
        optimizer: {
          ssr: {
            enabled: true,
            include: ['lib-a'],
          },
        },
      },
    },
  )
  expect(errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "re-exports": "passed",
      },
    }
  `)
  expect(stdout).toBeDefined()
})
