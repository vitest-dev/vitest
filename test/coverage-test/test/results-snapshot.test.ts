import { expect } from 'vitest'
import { isBrowser, isNativeRunner, readCoverageMap, runVitest, test } from '../utils'

test('coverage results matches snapshot', async () => {
  await runVitest({
    include: ['fixtures/test/math.test.ts', 'fixtures/test/even.test.ts'],
    coverage: {
      reporter: 'json',
      include: ['fixtures/src/math.ts', 'fixtures/src/even.ts', 'fixtures/src/untested-file.ts'],
    },
  })

  const coverageMap = await readCoverageMap()
  const fileCoverages = coverageMap.files().map((file) => coverageMap.fileCoverageFor(file))

  expect(fileCoverages).toMatchInlineSnapshot(`
    {
      "<process-cwd>/fixtures/src/even.ts": {
        "branches": "0/0 (100%)",
        "functions": "1/2 (50%)",
        "lines": "1/2 (50%)",
        "statements": "1/2 (50%)",
      },
      "<process-cwd>/fixtures/src/math.ts": {
        "branches": "0/0 (100%)",
        "functions": "1/4 (25%)",
        "lines": "1/4 (25%)",
        "statements": "1/4 (25%)",
      },
      "<process-cwd>/fixtures/src/untested-file.ts": {
        "branches": "0/2 (0%)",
        "functions": "0/4 (0%)",
        "lines": "0/6 (0%)",
        "statements": "0/6 (0%)",
      },
    }
  `)

  const lineCoverages = coverageMap.files().reduce(
    (all, file) => ({
      [file]: coverageMap.fileCoverageFor(file).getLineCoverage(),
      ...all,
    }),
    {},
  )

  expect(lineCoverages).toMatchInlineSnapshot(`
    {
      "<process-cwd>/fixtures/src/even.ts": {
        "2": 1,
        "6": 0,
      },
      "<process-cwd>/fixtures/src/math.ts": {
        "10": 0,
        "14": 0,
        "2": 1,
        "6": 0,
      },
      "<process-cwd>/fixtures/src/untested-file.ts": {
        "14": 0,
        "21": 0,
        "33": 0,
        "35": 0,
        "46": 0,
        "9": 0,
      },
    }
  `)
})

test.for(['node', 'jsdom'] as const)(
  'vite SSR generated code ignored in { environment: %s }',
  async (environment, { skip }) => {
    skip(isBrowser(), 'SSR not relevant to browser environment')

    // Node 22 runs into Module.registerHooks bug here, related to loading an ES module with require()
    skip(process.version.startsWith('v22') && isNativeRunner())

    await runVitest({
      include: ['fixtures/test/vite-ssr-imports.test.ts'],
      environment,
      coverage: { reporter: 'json' },
    })

    const coverageMap = await readCoverageMap()
    const fileCoverages = coverageMap.files().map((file) => coverageMap.fileCoverageFor(file))

    expect(fileCoverages).toMatchInlineSnapshot(`
      {
        "<process-cwd>/fixtures/src/node-built-ins.ts": {
          "branches": "0/0 (100%)",
          "functions": "2/2 (100%)",
          "lines": "3/3 (100%)",
          "statements": "3/3 (100%)",
        },
      }
    `)

    const lineCoverages = coverageMap.files().reduce(
      (all, file) => ({
        [file]: coverageMap.fileCoverageFor(file).getLineCoverage(),
        ...all,
      }),
      {},
    )

    expect(lineCoverages).toMatchInlineSnapshot(`
      {
        "<process-cwd>/fixtures/src/node-built-ins.ts": {
          "10": 1,
          "5": 1,
          "9": 1,
        },
      }
    `)
  },
)
