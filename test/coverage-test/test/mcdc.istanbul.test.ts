import { expect } from 'vitest'
import { captureStdout, readCoverageMap, runVitest, test } from '../utils'

const include = ['**/fixtures/src/mcdc.ts']
const fixture = 'fixtures/test/mcdc-fixture.test.ts'

test('collects MC/DC coverage when enabled', async () => {
  const stdout = captureStdout()

  await runVitest({
    include: [fixture],
    coverage: {
      mcdc: true,
      include,
      reporter: ['json', ['text', { maxCols: 120 }]],
    },
  })
  const textReport = stdout()

  const coverageMap = await readCoverageMap()
  const fileCoverage = coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/mcdc.ts')

  const { conditions, vectors } = fileCoverage.decisionMap![0]
  expect(conditions.map(({ start }) => start)).toEqual([
    { line: 6, column: 10 },
    { line: 6, column: 24 },
    { line: 6, column: 37 },
  ])
  expect(vectors).toEqual(['FF-', 'FTF', 'FTT', 'T-F', 'T-T'])
  expect(fileCoverage.d).toEqual({ 0: [1, 0, 1, 1, 0] })

  // only `isShared` has an independence pair: `FF-` and `FTT`
  expect(fileCoverage.getIndependencePairs()).toEqual({ 0: [null, [0, 2], null] })
  expect(fileCoverage.toSummary().mcdc).toEqual({ total: 3, covered: 1, skipped: 0, pct: 33.33 })

  expect(textReport).toContain('% MC/DC')
  expect(textReport).toMatch(
    /mcdc\.ts\s+\|\s+100\s+\|\s+100\s+\|\s+100\s+\|\s+100\s+\|\s+33\.33\s+\|/,
  )
})

test('does not collect MC/DC coverage by default', async () => {
  const stdout = captureStdout()

  await runVitest({
    include: [fixture],
    coverage: { include, reporter: ['json', 'text'] },
  })
  const textReport = stdout()

  const coverageMap = await readCoverageMap()
  const fileCoverage = coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/mcdc.ts')

  expect(fileCoverage.decisionMap).toBeUndefined()
  expect(fileCoverage.d).toBeUndefined()
  expect(fileCoverage.toSummary().mcdc).toBeUndefined()
  expect(textReport).not.toContain('MC/DC')
})

test('failing MC/DC thresholds', async () => {
  const { exitCode, stderr } = await runVitest(
    {
      include: [fixture],
      coverage: {
        mcdc: true,
        include,
        thresholds: {
          mcdc: 50,
          '**/fixtures/src/mcdc.ts': { mcdc: -1 },
        },
      },
    },
    { throwOnError: false },
  )

  expect(exitCode).toBe(1)
  expect(stderr).toContain(
    'ERROR: Coverage for MC/DC (33.33%) does not meet global threshold (50%)',
  )
  expect(stderr).toContain(
    'ERROR: Uncovered MC/DC (2) exceed "**/fixtures/src/mcdc.ts" threshold (1)',
  )
})

test('100% thresholds include MC/DC', async () => {
  const { exitCode, stderr } = await runVitest(
    {
      include: [fixture],
      coverage: { mcdc: true, include, thresholds: { 100: true } },
    },
    { throwOnError: false },
  )

  expect(exitCode).toBe(1)
  expect(stderr).toBe('ERROR: Coverage for MC/DC (33.33%) does not meet global threshold (100%)\n')
})

test('passing MC/DC thresholds', async () => {
  const { exitCode, stderr } = await runVitest({
    include: [fixture],
    coverage: { mcdc: true, include, thresholds: { mcdc: 33, perFile: { mcdc: -2 } } },
  })

  expect(exitCode).toBe(0)
  expect(stderr).toBe('')
})

test('ignores MC/DC thresholds when MC/DC is not collected', async () => {
  // e.g. thresholds shared with projects that collect MC/DC
  const { exitCode, stderr } = await runVitest({
    include: [fixture],
    coverage: { include, thresholds: { mcdc: 100, '**/fixtures/**': { mcdc: 100 } } },
  })

  expect(exitCode).toBe(0)
  expect(stderr).toBe('')
})

test('JSX elements and cached event handlers of Vue are not conditions', async () => {
  await runVitest({
    include: ['fixtures/test/mcdc-jsx-fixture.test.jsx', 'fixtures/test/vue-fixture.test.ts'],
    coverage: { mcdc: true, reporter: ['json'] },
  })

  const coverageMap = await readCoverageMap()
  const jsx = coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/mcdc-jsx.jsx')

  // `isOpen && <Modal />` has only one condition, and is not a decision
  expect(
    Object.values(jsx.decisionMap!).map(({ loc, conditions }) => ({
      line: loc.start.line,
      conditions: conditions.length,
    })),
  ).toEqual([
    { line: 3, conditions: 2 },
    { line: 5, conditions: 2 },
  ])

  // `@click="count++"` compiles to `_cache[0] || (_cache[0] = $event => count++)`
  const vue = coverageMap.files().filter((file) => file.endsWith('.vue'))
  expect(vue).toHaveLength(3)
  for (const file of vue) {
    expect(coverageMap.fileCoverageFor(file).decisionMap, file).toEqual({})
  }
})
