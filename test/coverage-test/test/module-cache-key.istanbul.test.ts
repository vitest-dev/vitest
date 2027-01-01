import { rmSync } from 'node:fs'
import { beforeEach, expect } from 'vitest'
import { readCoverageMap, runVitest, test } from '../utils'

const config = {
  include: ['fixtures/test/class-methods-fixture.test.ts'],
  fsModuleCache: true,
  fsModuleCachePath: './node_modules/.vitest-istanbul-cache-key',
}
const coverage = { include: ['**/fixtures/src/class-methods.ts'], reporter: 'json' as const }

beforeEach(() => {
  const cleanup = () => rmSync(config.fsModuleCachePath, { recursive: true, force: true })
  cleanup()

  return cleanup
})

test('fsModuleCache is not shared between different ignoreClassMethods', async () => {
  await runVitest({ ...config, coverage })
  expect(await readFunctionCount()).toBe(2)

  await runVitest({ ...config, coverage: { ...coverage, ignoreClassMethods: ['describe'] } })
  expect(await readFunctionCount()).toBe(1)
})

async function readFunctionCount() {
  const coverageMap = await readCoverageMap()

  return coverageMap.fileCoverageFor('<process-cwd>/fixtures/src/class-methods.ts').toSummary()
    .functions.total
}
