import { existsSync, rmSync } from 'node:fs'
import { playwright } from '@vitest/browser-playwright'
import { resolve } from 'pathe'
import { describe, expect, test } from 'vitest'
import * as testUtils from '#test-utils'

const mathTs = /* ts */ `
export function sum(a: number, b: number) {
  return a + b
}
`

const mathTestTs = /* ts */ `
import { expect, test } from 'vitest'

import { sum } from './math'

test('sum', () => {
  expect(sum(1, 2)).toBe(3)
})
`

const exampleTs = /* ts */ `
export function getHelloWorld() {
  return 'Hello world'
}
`

const exampleTestTs = /* ts */ `
import { expect, test } from 'vitest'

import { getHelloWorld } from './example'

test('getHello', async () => {
  expect(getHelloWorld()).toBe('Hello world')
})
`

// two test files, so the initial run reports "2 passed" and a "1 passed" wait
// can only be satisfied by a rerun of a single affected file
const baseFixture = {
  'math.ts': mathTs,
  'math.test.ts': mathTestTs,
  'example.ts': exampleTs,
  'example.test.ts': exampleTestTs,
}

function modifyContent(fileContent: string) {
  return `// Modified by file-watching.test.ts
${fileContent}
console.log("New code running"); // This is used to check that edited changes are actually run, and cached files are not run instead
  `
}

test('editing source file triggers re-run', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(baseFixture, { watch: true })

  fs.editFile('math.ts', modifyContent)

  await vitest.waitForStdout('New code running')
  await vitest.waitForStdout('RERUN  ../math.ts')
  await vitest.waitForStdout('1 passed')
})

test('editing file that was imported with a query reruns suite', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      ...baseFixture,
      '42.txt': '42\n',
      'answer.test.ts': /* ts */ `
import { expect, test } from 'vitest'

// @ts-expect-error not typed txt
import answer from './42.txt?raw'

test('answer is 42', () => {
  expect(answer).toContain('42')
})
`,
    },
    { watch: true },
  )

  fs.editFile('42.txt', (file) => `${file}\n`)

  await vitest.waitForStdout('RERUN  ../42.txt')
  await vitest.waitForStdout('1 passed')
})

test('editing force rerun trigger reruns all tests', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      ...baseFixture,
      'force-watch/trigger.js': 'export const trigger = false\n',
      'vitest.config.ts': /* ts */ `
export default {
  test: {
    forceRerunTriggers: ['**/force-watch/**'],
  },
}
`,
    },
    { watch: true },
  )

  await vitest.waitForStdout('Waiting for file changes...')
  vitest.resetOutput()

  fs.editFile('force-watch/trigger.js', modifyContent)

  await vitest.waitForStdout('RERUN  ../force-watch/trigger.js')
  await vitest.waitForStdout('example.test.ts')
  await vitest.waitForStdout('math.test.ts')
  await vitest.waitForStdout('2 passed')
})

test('editing test file triggers re-run', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(baseFixture, { watch: true })

  fs.editFile('math.test.ts', modifyContent)

  await vitest.waitForStdout('New code running')
  await vitest.waitForStdout('RERUN  ../math.test.ts')
  await vitest.waitForStdout('1 passed')
})

test('editing config file triggers re-run', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      ...baseFixture,
      'vitest.config.ts': /* ts */ `
export default {
  test: {
    reporters: 'verbose',
  },
}
`,
    },
    { watch: true, reporters: 'none' },
  )

  await vitest.waitForStdout('Waiting for file changes...')
  vitest.resetOutput()

  fs.editFile('vitest.config.ts', modifyContent)

  await vitest.waitForStdout('Restarting due to config changes')
  await vitest.waitForStdout('2 passed')
})

test('editing source file after a config restart triggers re-run', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      ...baseFixture,
      'vitest.config.ts': /* ts */ `
export default {
  test: {},
}
`,
    },
    // the config file must be a force rerun trigger, as it is by default,
    // so that the config change schedules a rerun of all test files
    { watch: true, forceRerunTriggers: ['**/vitest.config.*'] },
  )

  await vitest.waitForStdout('Waiting for file changes...')
  vitest.resetOutput()

  fs.editFile('vitest.config.ts', modifyContent)

  await vitest.waitForStdout('Restarting due to config changes')
  await vitest.waitForStdout('2 passed')
  await vitest.waitForStdout('Waiting for file changes...')
  vitest.resetOutput()

  fs.editFile('math.ts', modifyContent)

  await vitest.waitForStdout('RERUN  ../math.ts')
  await vitest.waitForStdout('1 passed')
})

test('editing a cached source file outside the root triggers re-run', async () => {
  const fs = testUtils.useTmpFS(
    {
      'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
      // keeps the workspace root at app/
      'app/pnpm-workspace.yaml': '',
      'app/vitest.config.mjs': /* js */ `
export default {
  test: {
    fsModuleCache: true,
    fsModuleCachePath: './node_modules/.vitest-fs-cache',
  },
}
`,
      'app/test/uses-lib.test.ts': /* ts */ `
import { expect, test } from 'vitest'
import { helper } from '../../lib/src/helper.ts'

test('uses lib', () => {
  expect(helper()).toBe(1)
})
`,
      'lib/src/helper.ts': `export const helper = () => 1\n`,
    },
    false,
  )
  const root = resolve(fs.root, 'app')

  // the first run writes the cache, so the watched run reads the helper from it
  const cold = await testUtils.runVitest({ root })
  expect(cold.errorTree()).toEqual({ 'test/uses-lib.test.ts': { 'uses lib': 'passed' } })
  await cold.ctx?.close()

  const { vitest } = await testUtils.runVitest({ root, watch: true })

  fs.editFile('lib/src/helper.ts', modifyContent)

  await vitest.waitForStdout('New code running')
  await vitest.waitForStdout('RERUN  ../../../lib/src/helper.ts')
  await vitest.waitForStdout('1 passed')
})

test('editing config file reloads new changes', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      ...baseFixture,
      'vitest.config.ts': /* ts */ `
export default {
  test: {
    reporters: 'verbose',
  },
}
`,
    },
    { watch: true, reporters: 'none' },
  )

  fs.editFile('vitest.config.ts', (content) =>
    content.replace("reporters: 'verbose'", "reporters: 'tap'"),
  )

  await vitest.waitForStdout('TAP version')
  await vitest.waitForStdout('ok 2')
})

test('adding a test file during configureVitest runs it only once', async () => {
  const { vitest } = await testUtils.runInlineTests(
    {
      'base.test.js': `
        import { test } from 'vitest'
        test('base test', () => {})
      `,
      'vitest.config.ts': `
        import { writeFileSync } from 'node:fs'
        import { resolve } from 'node:path'

        export default {
          plugins: [{
            name: 'create-test-during-startup',
            configureVitest({ project }) {
              writeFileSync(
                resolve(project.config.root, 'created-during-startup.test.js'),
                \`
                  import { test } from 'vitest'
                  test('created during startup', () => {
                    console.log('STARTUP_TEST_EXECUTED')
                  })
                \`,
              )
            },
          }],
        }
      `,
    },
    { watch: true, reporters: 'verbose' },
  )

  await vitest.waitForStdout('STARTUP_TEST_EXECUTED')
  await vitest.waitForStdout('2 passed')

  // Allow the watcher debounce to finish before checking for duplicate execution.
  await new Promise((resolve) => setTimeout(resolve, 200))

  const executions = vitest.stdout.match(/STARTUP_TEST_EXECUTED/g) || []
  expect(executions).toHaveLength(1)
})

test('adding a new test file triggers re-run', async () => {
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      'base.test.js': /* js */ `test("base test", () => {})`,
    },
    { watch: true, globals: true },
  )

  await vitest.waitForStdout('press h to show help')

  const testFileContent = `
import { expect, test } from "vitest";

test("dynamic test case", () => {
  console.log("Running added dynamic test")
  expect(true).toBeTruthy()
})
`

  fs.createFile('new-dynamic.test.ts', testFileContent)

  await vitest.waitForStdout('Running added dynamic test')
  await vitest.waitForStdout('RERUN  ../new-dynamic.test.ts')
  await vitest.waitForStdout('1 passed')
})

test('renaming an existing test file', { retry: 3 }, async () => {
  const { vitest, ctx, fs } = await testUtils.runInlineTests(
    {
      'before.test.js': /* js */ `
      import { expect, test } from "vitest";

      test("test case", () => {
        console.log("Running existing test")
        expect(true).toBeTruthy()
      })
    `,
    },
    { watch: true },
  )

  await vitest.waitForStdout('Running existing test')
  await vitest.waitForStdout('press h to show help')

  const fileAdded = new Promise<void>((resolve) => {
    ctx!.vite.watcher.on('add', () => {
      resolve()
    })
  })

  fs.renameFile('before.test.js', 'after.test.js')

  await vitest.waitForStdout('Test removed')
  await vitest.waitForStdout('Waiting for file changes...')
  await fileAdded

  vitest.write('p')
  await vitest.waitForStdout('Input filename pattern')
  vitest.write('before')
  await vitest.waitForStdout('Pattern matches no results')
  vitest.write('\n')
  await vitest.waitForStdout('No test files found')
  await vitest.waitForStdout('Waiting for file changes...')
  vitest.write('p')
  await vitest.waitForStdout('Input filename pattern')
  vitest.write('after')
  await vitest.waitForStdout('Pattern matches 1 result')
  vitest.write('\n')
  await vitest.waitForStdout('Filename pattern: after')
  await vitest.waitForStdout('1 passed')
})

test('editing source file generates new test report to file system', async () => {
  const { vitest, fs, root } = await testUtils.runInlineTests(baseFixture, {
    watch: true,
    reporters: ['verbose', 'junit'],
    outputFile: './test-results/junit.xml',
  })

  const report = resolve(root, 'test-results/junit.xml')

  // Test report should be generated on initial test run
  expect(existsSync(report)).toBe(true)

  // Test report should be re-generated on second test run
  rmSync(report)
  expect(existsSync(report)).toBe(false)

  vitest.resetOutput()
  fs.editFile('math.ts', modifyContent)

  await vitest.waitForStdout('JUNIT report written')
  expect(existsSync(report)).toBe(true)
})

describe('browser', () => {
  test.runIf(process.platform !== 'win32')(
    'editing source file triggers re-run',
    { retry: 3 },
    async () => {
      const { vitest, fs } = await testUtils.runInlineTests(baseFixture, {
        watch: true,
        browser: {
          instances: [{ browser: 'chromium' }],
          provider: playwright(),
          enabled: true,
          headless: true,
        },
      })

      fs.editFile('math.ts', modifyContent)

      await vitest.waitForStdout('New code running')
      await vitest.waitForStdout('RERUN  ../math.ts')
      await vitest.waitForStdout('1 passed')

      vitest.write('q')
    },
  )
})

test('editing the environment comment of a test file uses the new environment', async () => {
  // written this way so the comment is not picked up from this file
  const environmentComment = `// @vitest-${'environment'} custom`
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      'vitest.config.js': `
        import { fileURLToPath } from 'node:url'
        export default {
          resolve: {
            alias: {
              'vitest-environment-custom': fileURLToPath(new URL('./env.js', import.meta.url)),
            },
          },
        }
      `,
      'env.js': `
        export default {
          name: 'custom',
          viteEnvironment: 'ssr',
          setup() {
            globalThis.__environment = 'custom'
            return { teardown() { delete globalThis.__environment } }
          },
        }
      `,
      'basic.test.js': `
        import { expect, test } from 'vitest'
        test('environment', () => expect(globalThis.__environment).toBe('custom'))
      `,
    },
    { watch: true },
  )

  await vitest.waitForStdout('Tests failed. Watching for file changes...')
  vitest.resetOutput()

  fs.editFile('basic.test.js', (content) => `${environmentComment}\n${content}`)

  await vitest.waitForStdout('RERUN  ../basic.test.js')
  await vitest.waitForStdout('1 passed')
})

test.each([
  [
    'snapshot serializer',
    { snapshotSerializers: ['./loaded.js'] },
    `export default { serialize: () => '', test: () => false }`,
  ],
  ['diff config', { diff: './loaded.js' }, 'export default {}'],
])('editing a %s reruns the tests of its project', async (_, options, content) => {
  const { vitest, fs } = await testUtils.runInlineTests(
    {
      'loaded.js': content,
      'first/a.test.js': `
        import { test } from 'vitest'
        test('[first] reruns', () => {})
      `,
      'second/b.test.js': `
        import { test } from 'vitest'
        test("[second] doesn't rerun", () => {})
      `,
      'vitest.config.js': {
        test: {
          projects: [
            { test: { name: 'first', include: ['first/*.test.js'], ...options } },
            { test: { name: 'second', include: ['second/*.test.js'] } },
          ],
        },
      },
    },
    { watch: true },
  )

  await vitest.waitForStdout('Waiting for file changes...')
  vitest.resetOutput()

  fs.editFile('loaded.js', (file) => `${file}\n`)

  await vitest.waitForStdout('RERUN  ../loaded.js')
  await vitest.waitForStdout('Test Files  1 passed')
  expect(vitest.stdout).toContain('[first] reruns')
  expect(vitest.stdout).not.toContain("[second] doesn't rerun")
})

describe('dot folders', () => {
  const testFile = (name: string) => `
    import { test } from 'vitest'
    test('${name}', () => {})
  `

  test('editing a force rerun trigger inside a dot folder reruns all tests', async () => {
    const root = resolve(process.cwd(), `.vitest-test-${crypto.randomUUID()}`)
    const { editFile } = testUtils.useFS(root, {
      'vitest.config.js': { test: { forceRerunTriggers: ['**/trigger.js'] } },
      'trigger.js': 'export {}',
      'a.test.js': testFile('a'),
      'b.test.js': testFile('b'),
    })
    const { vitest } = await testUtils.runVitest({ root, watch: true })

    await vitest.waitForStdout('Waiting for file changes...')
    vitest.resetOutput()

    editFile('trigger.js', (content) => `${content}\n`)

    await vitest.waitForStdout('Test Files  2 passed')
    expect(vitest.stdout).toContain('a.test.js > a')
    expect(vitest.stdout).toContain('b.test.js > b')
  })

  test('creating a test file inside a dot folder runs it', async () => {
    const { vitest, fs } = await testUtils.runInlineTests(
      { 'a.test.js': testFile('a') },
      { watch: true },
    )

    await vitest.waitForStdout('Waiting for file changes...')
    vitest.resetOutput()

    fs.createFile('.storybook/new.test.js', testFile('new'))

    await vitest.waitForStdout('Test Files  1 passed')
    expect(vitest.stdout).toContain('.storybook/new.test.js > new')
  })
})
