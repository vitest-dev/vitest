import { pathToFileURL } from 'node:url'
import { resolve } from 'pathe'
import { expect } from 'vitest'
import { isNativeRunner, runVitest, test } from '../utils'

const logInspectorCalls = pathToFileURL(resolve('fixtures/log-inspector-calls.mjs')).href

test.skipIf(isNativeRunner()).each(['vmForks', 'vmThreads'] as const)(
  '%s starts coverage once per worker',
  async (pool) => {
    const { stdout } = await runVitest({
      include: ['fixtures/test/math.test.ts', 'fixtures/test/even.test.ts'],
      pool,
      fileParallelism: false,
      execArgv: ['--import', logInspectorCalls],
    })

    const calls = stdout.split('\n').filter((line) => line.startsWith('[inspector]'))

    expect(calls).toMatchInlineSnapshot(`
      [
        "[inspector] Profiler.enable",
        "[inspector] Profiler.startPreciseCoverage",
        "[inspector] Profiler.takePreciseCoverage",
        "[inspector] Profiler.takePreciseCoverage",
      ]
    `)
  },
)
