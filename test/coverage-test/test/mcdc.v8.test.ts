import { expect } from 'vitest'
import { readCoverageMap, runVitest, test } from '../utils'

test('warns that MC/DC is not supported', async () => {
  const { stderr } = await runVitest(
    {
      include: ['fixtures/test/mcdc-fixture.test.ts'],
      coverage: { mcdc: true, include: ['**/fixtures/src/mcdc.ts'], reporter: 'json' },
    },
    { throwOnError: false },
  )

  expect(stderr).toContain(
    '"coverage.mcdc" is supported only by the istanbul provider, MC/DC is not collected.',
  )

  const coverageMap = await readCoverageMap()
  const fileCoverage = coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/mcdc.ts')
  expect(fileCoverage.decisionMap).toBeUndefined()
})
