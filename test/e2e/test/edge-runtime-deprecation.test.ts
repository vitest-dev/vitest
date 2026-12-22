import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

// Node 25+ warns when the environment reads `localStorage`
const execArgv = ['--disable-warning=ExperimentalWarning']

const testFile = `
  import { expect, test } from 'vitest'
  test('uses the environment', () => expect(EdgeRuntime).toBe('edge-runtime'))
`

test('warns once when several projects use the built-in edge-runtime environment', async () => {
  const { stderr, testTree } = await runInlineTests(
    { 'a.test.js': testFile, 'b.test.js': testFile },
    {
      execArgv,
      projects: [
        { test: { name: 'one', environment: 'edge-runtime' } },
        { test: { name: 'two', environment: 'edge-runtime' } },
      ],
    },
  )

  expect(stderr).toMatchInlineSnapshot(`
    " DEPRECATED  The built-in \`edge-runtime\` environment is deprecated. Install \`@edge-runtime/vitest-environment\` and set \`environment\` to \`"@edge-runtime/vitest-environment"\` instead.
    "
  `)
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "uses the environment": "passed",
      },
      "b.test.js": {
        "uses the environment": "passed",
      },
    }
  `)
})

test('warns when the built-in edge-runtime environment is set in a comment', async () => {
  const { stderr, testTree } = await runInlineTests(
    { 'a.test.js': `// @vitest-environment edge-runtime\n${testFile}` },
    { execArgv },
  )

  expect(stderr).toMatchInlineSnapshot(`
    " DEPRECATED  The built-in \`edge-runtime\` environment is deprecated. Install \`@edge-runtime/vitest-environment\` and set \`environment\` to \`"@edge-runtime/vitest-environment"\` instead.
    "
  `)
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "a.test.js": {
        "uses the environment": "passed",
      },
    }
  `)
})
