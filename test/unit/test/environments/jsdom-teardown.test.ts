import { expect, test } from 'vitest'
import { builtinEnvironments } from 'vitest/runtime'
import { getWorkerState } from '../../../../packages/vitest/src/runtime/utils'

const { jsdom } = builtinEnvironments
const isThreads = getWorkerState().config.pool === 'threads'

test.runIf(isThreads)('teardown restores Request and URL', async () => {
  const NodeRequest = globalThis.Request
  const NodeURL = globalThis.URL

  const environment = await jsdom.setup(globalThis, {})
  await environment.teardown(globalThis)

  expect(globalThis.Request).toBe(NodeRequest)
  expect(globalThis.URL).toBe(NodeURL)
})
