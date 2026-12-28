import { expect } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { formatSummary, readCoverageMap, runVitest, test } from '../utils'

test.skipIf(!rolldownVersion)('covers tested and untested files in full bundle mode', async () => {
  const { ctx } = await runVitest(
    {
      include: ['fixtures/test/math.test.ts', 'fixtures/test/even.test.ts'],
      coverage: {
        include: ['fixtures/src/math.ts', 'fixtures/src/even.ts', 'fixtures/src/untested-file.ts'],
        reporter: 'json',
      },
    },
    undefined,
    { experimental: { bundledDev: true }, environments: { ssr: { isBundled: true } } },
  )

  const project = ctx!.projects[0]
  const { vite, name } = project.isBrowserEnabled()
    ? { vite: project.browser!.vite, name: 'client' }
    : { vite: project.vite, name: 'ssr' }
  expect(vite.environments[name].bundledDev).toBeDefined()

  const coverageMap = await readCoverageMap()
  const summary = Object.fromEntries(
    coverageMap
      .files()
      .map((file) => [file, formatSummary(coverageMap.fileCoverageFor(file).toSummary())]),
  )
  expect(summary).toMatchInlineSnapshot(`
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
  expect(coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/math.ts').getUncoveredLines())
    .toMatchInlineSnapshot(`
          [
            "6",
            "10",
            "14",
          ]
        `)
})

test.skipIf(!rolldownVersion)('covers dynamically imported files in full bundle mode', async () => {
  await runVitest(
    {
      include: ['fixtures/test/full-bundle-dynamic-fixture.test.ts'],
      coverage: { include: ['fixtures/src/math.ts'], reporter: 'json' },
    },
    undefined,
    { experimental: { bundledDev: true }, environments: { ssr: { isBundled: true } } },
  )

  const coverageMap = await readCoverageMap()
  expect(coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/math.ts').getUncoveredLines())
    .toMatchInlineSnapshot(`
    [
      "6",
      "10",
      "14",
    ]
  `)
})
