import path from 'pathe'
import { expect, test } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { buildTestProjectTree } from '../../test-utils'
import { instances, provider, runBrowserTests, runInlineBrowserTests } from './utils'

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

test.skipIf(!rolldownVersion)('recovers from a syntax error in watch mode', async () => {
  const { fs, vitest, testTree } = await runInlineBrowserTests(
    {
      'value.ts': `const = 1`,
      'basic.test.ts': `import { test } from 'vitest'; import './value'; test('basic', () => {})`,
      'other.test.ts': `import { test } from 'vitest'; test('other', () => {})`,
    },
    {
      $viteConfig: {
        experimental: { bundledDev: true },
      },
      watch: true,
      reporters: ['default'],
      browser: { instances: [instances[0]] },
    },
  )
  await vitest.waitForStdout('Watching for file changes')
  expect(vitest.stderr).toContain('value.ts:1:7')
  expect(vitest.stderr).toContain('The last full bundle mode build has failed.')

  vitest.resetOutput()
  fs.editFile('value.ts', () => `export const value = 1`)
  await vitest.waitForStdout('Waiting for file changes')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "basic": "passed",
      },
      "other.test.ts": {
        "other": "passed",
      },
    }
  `)
})

test.skipIf(!rolldownVersion)('reports the position in a dynamically imported file', async () => {
  const { buildTree, root } = await runInlineBrowserTests(
    {
      'src/lazy.ts': /* ts */ `
interface Removed { value: number }

export function fail() {
  throw new Error('lazy')
}
`,
      'lazy.test.ts': /* ts */ `
import { test } from 'vitest'

test('fails', async () => {
  const { fail } = await import('./src/lazy')
  fail()
})
`,
    },
    {
      $viteConfig: { experimental: { bundledDev: true } },
      browser: { instances: [instances[0]] },
    },
  )

  const tree = buildTree((testCase) => {
    const stack = testCase.result().errors?.[0].stacks?.[0]
    return stack && `${path.relative(root, stack.file)}:${stack.line}`
  })
  expect(tree).toMatchInlineSnapshot(`
    {
      "lazy.test.ts": {
        "fails": "src/lazy.ts:5",
      },
    }
  `)
})

test.skipIf(!rolldownVersion)('imports setup files and serializers from the bundle', async () => {
  const { stderr, buildTree } = await runInlineBrowserTests(
    {
      'setup.ts': `globalThis.setupRuns = (globalThis.setupRuns ?? 0) + 1`,
      'serializer.ts': /* ts */ `
export default {
  test: (value) => value?.type === 'file',
  serialize: () => 'file serializer',
}
`,
      'first.test.ts': /* ts */ `
import { expect, test } from 'vitest'

test('runs the setup file', () => {
  expect(globalThis.setupRuns).toBe(1)
  expect({ type: 'file' }).toMatchInlineSnapshot('file serializer')
})
`,
      'second.test.ts': /* ts */ `
import { expect, test } from 'vitest'

test('runs the setup file again', () => {
  expect(globalThis.setupRuns).toBe(2)
})
`,
    },
    {
      $viteConfig: { experimental: { bundledDev: true } },
      isolate: false,
      fileParallelism: false,
      includeTaskLocation: true,
      setupFiles: ['./setup.ts'],
      snapshotSerializers: ['./serializer.ts'],
      browser: { instances: [instances[0]] },
    },
  )

  expect(stderr).toBe('')
  const tree = buildTree((testCase) => ({
    state: testCase.result().state,
    line: testCase.location?.line,
  }))
  expect(tree).toMatchInlineSnapshot(`
    {
      "first.test.ts": {
        "runs the setup file": {
          "line": 4,
          "state": "passed",
        },
      },
      "second.test.ts": {
        "runs the setup file again": {
          "line": 4,
          "state": "passed",
        },
      },
    }
  `)
})

test.skipIf(!rolldownVersion)("doesn't reload the page while rerunning tests", async () => {
  const { fs, vitest } = await runInlineBrowserTests(
    {
      'value.ts': `export const value = 'initial'`,
      'slow.test.ts': /* ts */ `
import { test } from 'vitest'
import { value } from './value'

test('slow', async () => {
  console.log('started ' + value)
  await new Promise((resolve) => setTimeout(resolve, 1000))
  console.log('finished ' + value)
})
`,
    },
    {
      $viteConfig: {
        experimental: { bundledDev: true },
      },
      watch: true,
      reporters: ['default'],
      browser: { instances: [instances[0]] },
    },
  )
  await vitest.waitForStdout('Waiting for file changes')

  for (const value of ['first', 'second']) {
    vitest.resetOutput()
    fs.editFile('value.ts', () => `export const value = '${value}'`)
    await vitest.waitForStdout('Waiting for file changes')
    expect(vitest.stdout.match(/(?:started|finished) \w+/g)).toEqual([
      `started ${value}`,
      `finished ${value}`,
    ])
    expect(vitest.stderr).toBe('')
  }
})

test.skipIf(!rolldownVersion)('rejects init scripts of the provider instance', async () => {
  const { initScripts: _, ...option } = provider
  const { stderr } = await runInlineBrowserTests(
    { 'basic.test.ts': `import { test } from 'vitest'; test('basic', () => {})` },
    {
      $viteConfig: { experimental: { bundledDev: true } },
      browser: {
        instances: [instances[0]],
        provider: {
          ...option,
          providerFactory(project) {
            const instance = provider.providerFactory(project)
            instance.initScripts = ['/init.js']
            return instance
          },
        },
      },
    },
  )

  expect(stderr).toContain(
    `"initScripts" has to be returned from "defineBrowserProvider" instead of being defined on the provider instance.`,
  )
})
