import type { TestUserConfig } from 'vitest/node'
import { createRequire } from 'node:module'
import { describe, expect, test } from 'vitest'
import { runInlineTests, runVitest } from '../../test-utils'

test('correctly runs tests if custom env is a file', async () => {
  const { stderr, exitCode } = await runVitest({
    root: './fixtures/custom-file-env',
    config: false,
    environment: '../../custom.ts',
    environmentOptions: {
      custom: {
        option: 'custom-option',
      },
    },
  })

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
})

test('correctly runs tests if custom env is an absolute path', async () => {
  const require = createRequire(import.meta.url)

  const { stderr, exitCode } = await runVitest({
    root: './fixtures/custom-file-env',
    config: false,
    environment: require.resolve('vitest-environment-custom'),
    environmentOptions: {
      custom: {
        option: 'custom-option',
      },
    },
  })

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
})

describe.for(['scoped', '@scope/vitest-environment'])('package environment "%s"', (environment) => {
  const packageName = environment[0] === '@' ? environment : `vitest-environment-${environment}`
  const environmentPackage = {
    [`node_modules/${packageName}/package.json`]: JSON.stringify({
      name: packageName,
      type: 'module',
      exports: './index.js',
    }),
    [`node_modules/${packageName}/index.js`]: `
      import vm from 'node:vm'

      export default {
        name: 'package',
        viteEnvironment: 'ssr',
        setupVM() {
          const context = vm.createContext()
          const builtins = new Set(vm.runInContext('Object.getOwnPropertyNames(globalThis)', context))
          for (const key of Object.getOwnPropertyNames(globalThis)) {
            if (!builtins.has(key) && !key.endsWith('Storage')) {
              context[key] = globalThis[key]
            }
          }
          context.packageEnvironment = true
          return { getVmContext: () => context, teardown() {} }
        },
        setup(global) {
          global.packageEnvironment = true
          return { teardown() { delete global.packageEnvironment } }
        },
      }
    `,
  }
  const testFile = `
    import { expect, test } from 'vitest'
    test('uses the environment', () => expect(globalThis.packageEnvironment).toBe(true))
  `

  test.for<[string, TestUserConfig]>([
    ['forks', { pool: 'forks' }],
    ['vmForks', { pool: 'vmForks' }],
    ['native module runner', { experimental: { viteModuleRunner: false } }],
  ])('is loaded by its name with %s', async ([, options]) => {
    const { stderr, testTree } = await runInlineTests(
      { ...environmentPackage, 'basic.test.js': testFile },
      { environment, ...options },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "uses the environment": "passed",
        },
      }
    `)
  })

  test('is loaded from a comment', async () => {
    const { stderr, testTree } = await runInlineTests({
      ...environmentPackage,
      'basic.test.js': `// @vitest-environment ${environment}\n${testFile}`,
    })

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "uses the environment": "passed",
        },
      }
    `)
  })
})
