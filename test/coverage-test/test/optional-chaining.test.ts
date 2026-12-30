import { rmSync } from 'node:fs'
import { expect, onTestFinished } from 'vitest'
import { readCoverageMap, runVitest, test } from '../utils'

const include = ['fixtures/test/optional-chaining-fixture.test.ts']
const coverage = { include: ['**/fixtures/src/optional-chaining.ts'], reporter: 'json' as const }

test('optional chaining is not tracked by default', async () => {
  await runVitest({ include, coverage })

  const { branches } = await readBranches()

  expect(branches).toEqual([])
})

test('tracks optional chaining as branches when enabled', async () => {
  await runVitest({ include, coverage: { ...coverage, trackOptionalChaining: true } })

  const { branches, summary } = await readBranches()

  expect(branches).toMatchInlineSnapshot(`
    [
      "line 8, optional-chain: 1, 0",
      "line 12, optional-chain: 2, 1",
      "line 12, optional-chain: 1, 2",
      "line 16, optional-chain: 1, 1",
      "line 20, optional-chain: 0, 1",
    ]
  `)
  expect(summary).toMatchInlineSnapshot(`
    {
      "covered": 8,
      "pct": 80,
      "skipped": 0,
      "total": 10,
    }
  `)
})

test('fsModuleCache is not shared between tracked and untracked runs', async () => {
  const fsModuleCachePath = './node_modules/.vitest-optional-chaining-cache'
  onTestFinished(() => rmSync(fsModuleCachePath, { recursive: true, force: true }))

  const config = { include, fsModuleCache: true, fsModuleCachePath }

  await runVitest({ ...config, coverage })
  expect((await readBranches()).branches).toHaveLength(0)

  await runVitest({ ...config, coverage: { ...coverage, trackOptionalChaining: true } })
  expect((await readBranches()).branches).toHaveLength(5)
})

async function readBranches() {
  const coverageMap = await readCoverageMap()
  const fileCoverage = coverageMap.fileCoverageFor(
    '<process-cwd>/fixtures/src/optional-chaining.ts',
  )

  // Providers report the links of a chain in different order
  const branches = Object.entries(fileCoverage.branchMap)
    .map(([id, { type, loc }]) => ({ type, line: loc.start.line, counts: fileCoverage.b[id] }))
    .sort((a, b) => a.line - b.line || b.counts[0] - a.counts[0])
    .map(({ type, line, counts }) => `line ${line}, ${type}: ${counts.join(', ')}`)

  return { branches, summary: fileCoverage.toSummary().branches }
}
