import { createRequire } from 'node:module'
import { expect } from 'vitest'
import {
  coverageTest,
  isV8Provider,
  normalizeURL,
  readCoverageMap,
  runVitest,
  test,
} from '../utils'

test('counts are mapped to the right lines for a .cjs file loaded via createRequire (#12303)', async () => {
  await runVitest({
    include: [normalizeURL(import.meta.url)],
    coverage: { reporter: 'json', include: ['fixtures/src/count.cjs'] },
  })

  const coverageMap = await readCoverageMap()
  const fileCoverage = coverageMap.fileCoverageFor(
    '<process-cwd>/fixtures/src/count.cjs',
  )

  if (isV8Provider()) {
    const lines = fileCoverage.getLineCoverage()

    // `if (x > 0)` runs for every element, its body only for positive ones
    expect(lines[15]).toBe(4)
    expect(lines[16]).toBe(2)

    const branchId = Object.keys(fileCoverage.branchMap).find(
      (id) => fileCoverage.branchMap[id].line === 15,
    )
    expect(branchId).toBeTypeOf('string')
    expect(fileCoverage.b[branchId!]).toEqual([2, 2])
  }
})

coverageTest("load .cjs file using require so it's not intercepted by Vite", () => {
  const { count } = createRequire(import.meta.url)('../fixtures/src/count.cjs')

  expect(count([0, 1, -1, 2])).toBe(2)
})
