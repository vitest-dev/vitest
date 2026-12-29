import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import { isBrowser, isNativeRunner, readCoverageMap, runVitest, test } from '../utils'

test('excludes Vite transforms done for CJS dependency', async () => {
  await runVitest(
    {
      include: ['fixtures/test/cjs-dependency.test.ts'],
      coverage: {
        reporter: 'json',
      },
    },
    undefined,
    {
      cacheDir: fileURLToPath(new URL('./node_modules/.vite', import.meta.url)),
      optimizeDeps: { include: ['@vitest/cjs-lib'] },
    },
  )
  const coverageMap = await readCoverageMap()
  const files = coverageMap.files()

  expect(files).toMatchInlineSnapshot(`
    [
      "<process-cwd>/fixtures/src/cjs-dependency.ts",
    ]
  `)

  const fileCoverage = coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/cjs-dependency.ts')

  // There should be 0 branches (#8717)
  expect(Object.keys(fileCoverage.b)).toHaveLength(0)
  expect(Object.keys(fileCoverage.branchMap)).toHaveLength(0)
})

test('excludes Vite transforms done for namespace import of CJS dependency', async () => {
  await runVitest(
    {
      include: ['fixtures/test/cjs-dependency-namespace.test.ts'],
      coverage: {
        reporter: 'json',
      },
    },
    undefined,
    {
      cacheDir: fileURLToPath(new URL('./node_modules/.vite', import.meta.url)),
      optimizeDeps: { include: ['@vitest/cjs-lib'] },
    },
  )
  const coverageMap = await readCoverageMap()
  const fileCoverage = coverageMap.fileCoverageFor(
    '<process-cwd>/fixtures/src/cjs-dependency-namespace.ts',
  )

  // There should be 0 branches (#11675)
  expect(Object.keys(fileCoverage.b)).toHaveLength(0)
  expect(Object.keys(fileCoverage.branchMap)).toHaveLength(0)
})

test('excludes Vite transforms done for CJS dependency with legacy.inconsistentCjsInterop', async () => {
  await runVitest(
    {
      include: ['fixtures/test/cjs-dependency.test.ts'],
      coverage: {
        reporter: 'json',
      },
    },
    undefined,
    {
      cacheDir: fileURLToPath(new URL('./node_modules/.vite', import.meta.url)),
      optimizeDeps: { include: ['@vitest/cjs-lib'] },
      legacy: { inconsistentCjsInterop: true },
    },
  )
  const coverageMap = await readCoverageMap()
  const fileCoverage = coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/cjs-dependency.ts')

  // There should be 0 branches (#11980)
  expect(Object.keys(fileCoverage.b)).toHaveLength(0)
  expect(Object.keys(fileCoverage.branchMap)).toHaveLength(0)
})

test.for(['node', 'jsdom'] as const)(
  'excludes Vite transforms done for named import of CJS dependency in { environment: %s }',
  async (environment, { skip }) => {
    skip(isBrowser() || isNativeRunner(), 'Vite CJS interop not used')

    await runVitest(
      {
        include: ['fixtures/test/cjs-dependency-named.test.ts'],
        environment,
        deps: {
          optimizer: {
            [environment === 'node' ? 'ssr' : 'client']: {
              enabled: true,
              include: ['@vitest/cjs-lib'],
            },
          },
        },
        coverage: {
          reporter: 'json',
        },
      },
      undefined,
      {
        cacheDir: fileURLToPath(new URL('./node_modules/.vite', import.meta.url)),
        optimizeDeps: { include: ['@vitest/cjs-lib'] },
      },
    )
    const coverageMap = await readCoverageMap()
    const fileCoverage = coverageMap.fileCoverageFor(
      '<process-cwd>/fixtures/src/cjs-dependency-named.ts',
    )

    expect(fileCoverage.getLineCoverage()).toMatchInlineSnapshot(`
      {
        "4": 1,
        "5": 1,
      }
    `)
  },
)
