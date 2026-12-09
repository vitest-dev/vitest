import path from 'pathe'
import { expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { buildTestProjectTree } from '../../test-utils'
import { instances, runBrowserTests } from './utils'

test.skipIf(!rolldownVersion)('runs browser tests in full bundle mode', async () => {
  const { thrown, results, ctx } = await runBrowserTests({
    root: './fixtures/full-bundle',
  })

  expect(thrown).toBe(false)
  for (const project of ctx.projects) {
    expect(project.browser!.vite.environments.client.bundledDev).toBeDefined()
  }

  const projectTree = buildTestProjectTree(results, (testCase) => {
    const result = testCase.result()
    if (result.state !== 'failed') {
      return result.state
    }
    return result.errors?.map((error) => {
      const stack = error.stacks?.[0]
      return {
        message: error.message,
        stack: stack && `${path.relative(ctx.config.root, stack.file)}:${stack.line}`,
      }
    })
  })
  expect(Object.keys(projectTree).sort()).toEqual(instances.map((i) => i.browser).sort())

  for (const { browser } of instances) {
    expect(projectTree[browser!]).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "imports a bundled module": "passed",
          "runs in the browser": "passed",
        },
        "error.test.ts": {
          "fails": [
            {
              "message": "expected 2 to be 3 // Object.is equality",
              "stack": "error.test.ts:5",
            },
          ],
        },
      }
    `)
  }
})
