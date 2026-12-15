import type { RunnerTestFile as File, RunnerTestCase as Test } from 'vitest'
import type { TestUserConfig, Vitest } from 'vitest/node'
import type { RunVitestConfig } from '#test-utils'
import type { HTMLReportMetadata } from '../../../../packages/ui/client/composables/client/static.js'
import type { MergeReport } from '../../../../packages/vitest/src/node/reporters/blob.js'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { playwright } from '@vitest/browser-playwright'
import { parseStructured } from '@vitest/utils/serialize'
import { dirname, resolve } from 'pathe'
import { beforeEach, expect, test, TestRunner } from 'vitest'
import { version } from 'vitest/package.json'
import { buildTestTree, runVitest, useFS, useTmpFS } from '#test-utils'
import { stringifyBlob } from '../../../../packages/vitest/src/node/reporters/blob.js'
import { getSharedModuleGraphByProject } from '../../../../packages/vitest/src/utils/graph.js'

// always relative to CWD because it's used only from the CLI,
// so we need to correctly resolve it here
const reportsDir = resolve('./fixtures/reporters/merge-reports/.vitest/blob')

beforeEach(() => {
  rmSync(reportsDir, { force: true, recursive: true })
})

test('merge reports', async () => {
  await runVitest({
    root: './fixtures/reporters/merge-reports',
    include: ['first.test.ts'],
    reporters: [['blob', { outputFile: './.vitest/blob/first-run.json' }]],
  })

  await runVitest({
    root: './fixtures/reporters/merge-reports',
    include: ['second.test.ts'],
    reporters: [['blob', { outputFile: './.vitest/blob/second-run.json' }]],
  })

  const {
    stdout: reporterDefault,
    stderr: stderrDefault,
    exitCode,
  } = await runVitest({
    root: './fixtures/reporters/merge-reports',
    mergeReports: reportsDir,
    reporters: [['default', { isTTY: false }]],
  })

  expect(exitCode).toBe(1)

  const stdoutCheck = trimReporterOutput(reporterDefault)
  const stderrArr = stderrDefault.split('\n')
  const stderrCheck = [...stderrArr.slice(4, 19), ...stderrArr.slice(21, -3)]

  expect(stderrDefault).toMatch('Failed Tests 2')

  expect(stderrCheck.join('\n')).toMatchInlineSnapshot(`
    "AssertionError: expected 1 to be 2 // Object.is equality

    - Expected
    + Received

    - 2
    + 1

     ❯ first.test.ts:15:13
         13| test('test 1-2', () => {
         14|   console.log('test 1-2')
         15|   expect(1).toBe(2)
           |             ^
         16| })
         17|

     FAIL  second.test.ts > test 2-1
    AssertionError: expected 1 to be 2 // Object.is equality

    - Expected
    + Received

    - 2
    + 1

     ❯ second.test.ts:5:13
          3| test('test 2-1', () => {
          4|   console.log('test 2-1')
          5|   expect(1).toBe(2)
           |             ^
          6| })
          7|
    "
  `)

  expect(stdoutCheck).toMatchInlineSnapshot(`
    "stdout | first.test.ts
    global scope

    stdout | first.test.ts > test 1-1
    beforeEach

    stdout | first.test.ts > test 1-2
    beforeEach

    stdout | first.test.ts > test 1-2
    test 1-2

     ❯ first.test.ts (2 tests | 1 failed) <time>
       ✓ test 1-1 <time>
       × test 1-2 <time>
    stdout | second.test.ts > test 2-1
    test 2-1

     ❯ second.test.ts (3 tests | 1 failed) <time>
       × test 2-1 <time>
       ✓ group (2)
         ✓ test 2-2 <time>
         ✓ test 2-3 <time>

     Test Files  2 failed (2)
          Tests  2 failed | 3 passed (5)
           Seed  <seed>
       Duration  <time> (<breakdown>)
       Per blob  <time> <time>"
  `)

  const { ctx } = await runVitest({
    root: './fixtures/reporters/merge-reports',
    mergeReports: reportsDir,
    reporters: 'json',
  })

  const slash = (r: string) => r.replace(/\\/g, '/')
  const path = (r: string) => slash(r).replace(new RegExp(slash(process.cwd()), 'gi'), '<root>')

  const json = JSON.parse(
    readFileSync(resolve(ctx!.config.root, '.vitest/json/output.json'), 'utf-8'),
  )
  json.testResults.forEach((result: any) => {
    result.startTime = '<time>'
    result.endTime = '<time>'
    result.name = path(result.name)
    result.assertionResults.forEach((assertion: any) => {
      delete assertion.duration
      assertion.failureMessages = assertion.failureMessages.map((m: string) => {
        return m.split('\n').slice(0, 2).map(path).join('\n')
      })
    })
  })
  json.startTime = '<time>'

  expect(json).toMatchInlineSnapshot(`
    {
      "numFailedTestSuites": 2,
      "numFailedTests": 2,
      "numPassedTestSuites": 1,
      "numPassedTests": 3,
      "numPendingTestSuites": 0,
      "numPendingTests": 0,
      "numTodoTests": 0,
      "numTotalTestSuites": 3,
      "numTotalTests": 5,
      "snapshot": {
        "added": 0,
        "didUpdate": false,
        "failure": false,
        "filesAdded": 0,
        "filesRemoved": 0,
        "filesRemovedList": [],
        "filesUnmatched": 0,
        "filesUpdated": 0,
        "matched": 0,
        "total": 0,
        "unchecked": 0,
        "uncheckedKeysByFile": [],
        "unmatched": 0,
        "updated": 0,
      },
      "startTime": "<time>",
      "success": false,
      "testResults": [
        {
          "assertionResults": [
            {
              "ancestorTitles": [],
              "benchmarks": [],
              "failureMessages": [],
              "fullName": "test 1-1",
              "meta": {},
              "status": "passed",
              "tags": [],
              "title": "test 1-1",
            },
            {
              "ancestorTitles": [],
              "benchmarks": [],
              "failureMessages": [
                "AssertionError: expected 1 to be 2 // Object.is equality
        at <root>/fixtures/reporters/merge-reports/first.test.ts:15:13",
              ],
              "fullName": "test 1-2",
              "meta": {},
              "status": "failed",
              "tags": [],
              "title": "test 1-2",
            },
          ],
          "endTime": "<time>",
          "message": "",
          "name": "<root>/fixtures/reporters/merge-reports/first.test.ts",
          "startTime": "<time>",
          "status": "failed",
        },
        {
          "assertionResults": [
            {
              "ancestorTitles": [],
              "benchmarks": [],
              "failureMessages": [
                "AssertionError: expected 1 to be 2 // Object.is equality
        at <root>/fixtures/reporters/merge-reports/second.test.ts:5:13",
              ],
              "fullName": "test 2-1",
              "meta": {},
              "status": "failed",
              "tags": [],
              "title": "test 2-1",
            },
            {
              "ancestorTitles": [
                "group",
              ],
              "benchmarks": [],
              "failureMessages": [],
              "fullName": "group test 2-2",
              "meta": {},
              "status": "passed",
              "tags": [],
              "title": "test 2-2",
            },
            {
              "ancestorTitles": [
                "group",
              ],
              "benchmarks": [],
              "failureMessages": [],
              "fullName": "group test 2-3",
              "meta": {},
              "status": "passed",
              "tags": [],
              "title": "test 2-3",
            },
          ],
          "endTime": "<time>",
          "message": "",
          "name": "<root>/fixtures/reporters/merge-reports/second.test.ts",
          "startTime": "<time>",
          "status": "failed",
        },
      ],
    }
  `)
})

test('total and merged execution times are shown', async () => {
  for (const [_index, name] of ['first.test.ts', 'second.test.ts'].entries()) {
    const index = 1 + _index
    const file = TestRunner.createFileTask(
      resolve('./fixtures/reporters/merge-reports', name),
      resolve('./fixtures/reporters/merge-reports'),
      '',
    )
    file.tasks.push(createTest('some test', file))
    file.collectDuration = 2000 * index
    file.collectFetchDuration = 2000 * index

    await writeBlob(
      [[file], [], 1500 * index, {}, null],
      resolve(`./fixtures/reporters/merge-reports/.vitest/blob/blob-${index}-2.json`),
    )
  }

  const { stdout } = await runVitest({
    root: resolve('./fixtures/reporters/merge-reports'),
    mergeReports: resolve('./fixtures/reporters/merge-reports/.vitest/blob'),
    reporters: [['default', { isTTY: false }]],
  })

  expect(stdout).toContain('✓ first.test.ts (1 test)')
  expect(stdout).toContain('✓ second.test.ts (1 test)')

  expect(stdout).toContain('Duration  4.50s (transform 100%')
  expect(stdout).toContain('Per blob  1.50s 3.00s')
})

test('blobs encoded with flatted by an older version fail the version check', async () => {
  mkdirSync(reportsDir, { recursive: true })
  // flatted writes the root first, so the version is the second entry
  writeFileSync(resolve(reportsDir, 'blob-1-1.json'), '[["1"],"5.1.0"]')

  const { stderr } = await runVitest({
    root: resolve('./fixtures/reporters/merge-reports'),
    mergeReports: reportsDir,
  })

  const error = stderr
    .split('\n')
    .find((line) => line.startsWith('Error:'))
    ?.replace(reportsDir, '<blobs>')
    .replace(version, '<version>')
  expect(error).toMatchInlineSnapshot(
    `"Error: the blobs in "<blobs>" were generated by a different version of Vitest. Expected v<version>, but received v5.1.0"`,
  )
})

test('merged reports show the seed once if all blobs have the same seed', async () => {
  await runShard('first.test.ts', 42)
  await runShard('second.test.ts', 42)

  const { stdout } = await runVitest({
    root: './fixtures/reporters/merge-reports',
    mergeReports: reportsDir,
    seed: 7,
    reporters: [['default', { isTTY: false }]],
  })

  expect(seedSummary(stdout)).toMatchInlineSnapshot(`"       Seed  42"`)
})

test('merged reports show the seed of each blob if the seeds are different', async () => {
  await runShard('first.test.ts', 42)
  await runShard('second.test.ts', 158412337095872)

  const { stdout } = await runVitest({
    root: './fixtures/reporters/merge-reports',
    mergeReports: reportsDir,
    seed: 7,
    reporters: [['default', { isTTY: false }]],
  })

  expect(seedSummary(stdout)).toMatchInlineSnapshot(`
    "       Seed  42 (first.json)
                 158412337095872 (second.json)"
  `)
})

function runShard(file: string, seed: number) {
  return runVitest({
    root: './fixtures/reporters/merge-reports',
    include: [file],
    seed,
    reporters: [['blob', { outputFile: `./.vitest/blob/${file.replace('.test.ts', '')}.json` }]],
  })
}

function seedSummary(stdout: string) {
  const rows = stdout.split('\n')
  return rows
    .slice(
      rows.findIndex((row) => row.includes('Tests ')) + 1,
      rows.findIndex((row) => row.includes('Start at')),
    )
    .join('\n')
}

test('merges reports with a file-less imported module graph entry', async () => {
  const root = resolve(process.cwd(), `vitest-test-${crypto.randomUUID()}`)
  useFS(root, {
    // TODO: vite 8 crashes when trying to resolve
    // non existing `imports` subpath in `test/e2e/package.json`.
    'package.json': '{ "type": "module" }',
    'repro1.test.ts': `
test('repro1', async () => {
  await expect(import('#repro1')).rejects.toThrow()
})
`,
    'repro2.test.ts': `
import * as repro from "#repro2";

vi.mock("#repro2", () => ({
  someExport: { mocked: true },
}));

it("repro2", () => {
  expect(repro.someExport).toEqual({ mocked: true })
});
`,
  })

  const result1 = await runVitest({
    root,
    reporters: ['blob'],
    globals: true,
  })
  expect(result1.stderr).toMatchInlineSnapshot(`""`)
  expect(result1.errorTree()).toMatchInlineSnapshot(`
    {
      "repro1.test.ts": {
        "repro1": "passed",
      },
      "repro2.test.ts": {
        "repro2": "passed",
      },
    }
  `)
  expect(result1.exitCode).toBe(0)

  const result2 = await runVitest({
    root,
    mergeReports: resolve(root, '.vitest/blob'),
  })
  expect(result2.stderr).toMatchInlineSnapshot(`""`)
  expect(result2.errorTree()).toMatchInlineSnapshot(`
    {
      "repro1.test.ts": {
        "repro1": "passed",
      },
      "repro2.test.ts": {
        "repro2": "passed",
      },
    }
  `)
  expect(result2.exitCode).toBe(0)
})

test.for(['node', 'browser'])('module graph and html reporter $0', async (mode) => {
  const root = resolve('./fixtures/reporters/merge-reports-module-graph')
  const reportsDir = resolve(root, '.vitest/blob')
  rmSync(reportsDir, { force: true, recursive: true })

  const baseConfig = () => {
    const baseConfig: TestUserConfig = {
      root,
    }

    if (mode === 'browser') {
      baseConfig.browser = {
        enabled: true,
        provider: playwright(),
        instances: [
          {
            browser: 'chromium',
          },
        ],
        headless: true,
      }
    }
    return baseConfig
  }

  // run tests and keep the module graph the html reporter would store as the reference
  const result = await runVitest({
    ...baseConfig(),
    reporters: ['blob'],
  })
  expect.assert(result.ctx)
  const generatedModuleGraphJson = getSerializedModuleGraph(result.ctx)
  if (mode === 'browser') {
    expect(generatedModuleGraphJson).toMatchInlineSnapshot(`
      "{
        "chromium": {
          "client": {
            "modules": {
              "<root>/basic.test.ts": {
                "external": false,
                "imports": [
                  "<optimized-deps>/vitest.js",
                  "<root>/sub/format.ts",
                  "<root>/util.ts"
                ]
              },
              "<optimized-deps>/obug.js": {
                "external": true,
                "imports": []
              },
              "<optimized-deps>/vitest.js": {
                "external": true,
                "imports": []
              },
              "<root>/second.test.ts": {
                "external": false,
                "imports": [
                  "<optimized-deps>/vitest.js",
                  "<root>/util.ts",
                  "<optimized-deps>/obug.js"
                ]
              },
              "<root>/sub/format.ts": {
                "external": false,
                "imports": [
                  "<root>/sub/subject.ts"
                ]
              },
              "<root>/sub/subject.ts": {
                "external": false,
                "imports": []
              },
              "<root>/util.ts": {
                "external": false,
                "imports": [
                  "<root>/sub/subject.ts"
                ]
              }
            },
            "rootsByTestFile": {
              "<root>/basic.test.ts": [
                "<root>/basic.test.ts"
              ],
              "<root>/second.test.ts": [
                "<root>/second.test.ts"
              ]
            }
          }
        }
      }"
    `)
  } else {
    expect(generatedModuleGraphJson).toMatchInlineSnapshot(`
      "{
        "": {
          "ssr": {
            "modules": {
              "<node_modules>/obug/dist/ansi.js": {
                "external": true,
                "imports": []
              },
              "<root>/basic.test.ts": {
                "external": false,
                "imports": [
                  "<root>/sub/format.ts",
                  "<root>/util.ts"
                ]
              },
              "<root>/second.test.ts": {
                "external": false,
                "imports": [
                  "<root>/util.ts",
                  "<node_modules>/obug/dist/ansi.js"
                ]
              },
              "<root>/sub/format.ts": {
                "external": false,
                "imports": [
                  "<root>/sub/subject.ts"
                ]
              },
              "<root>/sub/subject.ts": {
                "external": false,
                "imports": []
              },
              "<root>/util.ts": {
                "external": false,
                "imports": [
                  "<root>/sub/subject.ts"
                ]
              }
            },
            "rootsByTestFile": {
              "<root>/basic.test.ts": [
                "<root>/basic.test.ts"
              ],
              "<root>/second.test.ts": [
                "<root>/second.test.ts"
              ]
            }
          }
        }
      }"
    `)
  }

  // merging the blob restores the same module graph
  const result2 = await runVitest({
    ...baseConfig(),
    mergeReports: reportsDir,
  })
  expect(result2.stderr).toMatchInlineSnapshot(`""`)
  expect.assert(result2.ctx)
  const restoredModuleGraphJson = getSerializedModuleGraph(result2.ctx)
  expect(restoredModuleGraphJson).toBe(generatedModuleGraphJson)

  // the html report generated from the blob stores the same module graph
  const result3 = await runVitest({
    ...baseConfig(),
    mergeReports: reportsDir,
    reporters: ['html'],
  })
  expect(result3.stderr).toMatchInlineSnapshot(`""`)
  expect(result3.stdout).toMatchInlineSnapshot(`
    " HTML  Report is generated
           You can run npx vite preview --outDir .vitest to see the test results.
    "
  `)
  expect.assert(result3.ctx)
  expect(getHtmlReportModuleGraph(result3.ctx)).toBe(generatedModuleGraphJson)
})

function getSerializedModuleGraph(ctx: Vitest) {
  return normalizeModuleGraphJson(ctx, getSharedModuleGraphByProject(ctx.state.getTestModules()))
}

function getHtmlReportModuleGraph(ctx: Vitest) {
  const metadata: HTMLReportMetadata = parseStructured(
    gunzipSync(readFileSync(resolve(ctx.config.root, '.vitest/ui/html.meta.json.gz'))).toString(),
  )
  return normalizeModuleGraphJson(ctx, metadata.moduleGraph)
}

function normalizeModuleGraphJson(ctx: Vitest, moduleGraph: object) {
  // sort object keys since their order follows test file order, which isn't stable
  const sortKeys = (_key: string, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value
  return JSON.stringify(moduleGraph, sortKeys, 2)
    .replaceAll(ctx.config.root, '<root>')
    .replace(/"[^"\n]*\/node_modules\//g, '"<node_modules>/')
    .replace(/<node_modules>\/\.vite\/vitest\/[a-f0-9]{40}\/deps\/([^"?]+)/g, '<optimized-deps>/$1')
    .replace(/\?v=[a-f0-9]+/g, '?v=<hash>')
}

function trimReporterOutput(report: string) {
  const rows = report
    .replace(/(?:[a-z]+ \d+%(?:, )?)+/g, '<breakdown>')
    .replace(/\d+ms/g, '<time>')
    .replace(/\d+\.\d+s/g, '<time>')
    .replace(/blob report written to (.*)/g, 'blob report written to <path>')
    // the seeds are random, and blobs with other seeds add 1 row for each blob
    .replace(/^( +Seed {2}).*(?:\n {13}\d+ \([^)]+\))*$/m, '$1<seed>')
    .replace(/(Cache {2}).*/g, '$1<cache>')
    .split('\n')

  // Trim start and end, capture just rendered tree
  rows.splice(0, 1 + rows.findIndex((row) => row.includes('RUN  v')))
  rows.splice(
    rows.findIndex((row) => row.includes('Start at')),
    1,
  )

  return rows.join('\n').trim()
}

function createTest(name: string, file: File): Test {
  file.result = { state: 'pass' }

  return {
    type: 'test',
    name,
    fullName: `${file.fullName} > ${name}`,
    fullTestName: `${file.fullTestName} > ${name}`,
    id: `${file.id}_0`,
    mode: 'run',
    file,
    suite: file,
    annotations: [],
    artifacts: [],
    timeout: 0,
    result: { state: 'pass' },
    meta: {},
    context: {} as any,
    benchmarks: [],
  }
}

test('merge reports with labels', async () => {
  const root = resolve(process.cwd(), `vitest-test-${crypto.randomUUID()}`)
  useFS(root, {
    'first.test.ts': `
test("always good", () => {})

test("works on linux", () => {
  expect(process.env.TEST_LABEL_ENV === 'linux').toBe(true)
})

test("works on macos", () => {
  expect(process.env.TEST_LABEL_ENV === 'macos').toBe(true)
})
`,
    'second.test.ts': `
test("linux only", () => {})
`,
    'third.test.ts': `
test("macos only", () => {})
`,
  })
  process.env.TEST_LABEL_ENV = 'linux'
  const result1 = await runVitest(
    {
      root,
      globals: true,
      reporters: [['blob', { label: 'linux' }]],
    },
    ['first', 'second'],
  )
  expect(result1.stderr).toMatchInlineSnapshot(`""`)
  expect(result1.errorTree()).toMatchInlineSnapshot(`
    {
      "first.test.ts": {
        "always good": "passed",
        "works on linux": "passed",
        "works on macos": [
          "expected false to be true // Object.is equality",
        ],
      },
      "second.test.ts": {
        "linux only": "passed",
      },
    }
  `)
  process.env.TEST_LABEL_ENV = 'macos'
  process.env.VITEST_BLOB_LABEL = 'macos' // test VITEST_BLOB_LABEL
  const result2 = await runVitest(
    {
      root,
      globals: true,
      reporters: [
        'blob',
        // test the original run's reporter doesn't include label
        'verbose',
      ],
    },
    ['first', 'third'],
  )
  delete process.env.VITEST_BLOB_LABEL
  expect(trimReporterOutput(result2.stdout)).toMatchInlineSnapshot(`
    "✓ first.test.ts > always good <time>
     × first.test.ts > works on linux <time>
       → expected false to be true // Object.is equality
     ✓ first.test.ts > works on macos <time>
     ✓ third.test.ts > macos only <time>

     Test Files  1 failed | 1 passed (2)
          Tests  1 failed | 3 passed (4)
           Seed  <seed>
          Cache  <cache>
       Duration  <time> (<breakdown>)

    blob report written to <path>"
  `)
  expect(result2.stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  first.test.ts > works on linux
    AssertionError: expected false to be true // Object.is equality

    - Expected
    + Received

    - true
    + false

     ❯ first.test.ts:5:50
          3|
          4| test("works on linux", () => {
          5|   expect(process.env.TEST_LABEL_ENV === 'linux').toBe(true)
           |                                                  ^
          6| })
          7|

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

    "
  `)
  expect(result2.errorTree()).toMatchInlineSnapshot(`
    {
      "first.test.ts": {
        "always good": "passed",
        "works on linux": [
          "expected false to be true // Object.is equality",
        ],
        "works on macos": "passed",
      },
      "third.test.ts": {
        "macos only": "passed",
      },
    }
  `)
  const blobDir = resolve(root, '.vitest/blob')
  const result = await runVitest({
    root,
    mergeReports: blobDir,
  })
  expect(readdirSync(blobDir)).toMatchInlineSnapshot(`
    [
      "blob-linux.json",
      "blob-macos.json",
    ]
  `)
  expect(trimReporterOutput(result.stdout)).toMatchInlineSnapshot(`
    "✓  linux  first.test.ts > always good <time>
     ✓  linux  first.test.ts > works on linux <time>
     ×  linux  first.test.ts > works on macos <time>
       → expected false to be true // Object.is equality
     ✓  linux  second.test.ts > linux only <time>
     ✓  macos  first.test.ts > always good <time>
     ×  macos  first.test.ts > works on linux <time>
       → expected false to be true // Object.is equality
     ✓  macos  first.test.ts > works on macos <time>
     ✓  macos  third.test.ts > macos only <time>

     Test Files  2 failed | 2 passed (4)
          Tests  2 failed | 6 passed (8)
           Seed  <seed>
       Duration  <time> (<breakdown>)
       Per blob  <time> <time>"
  `)
  expect(result.stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

     FAIL   linux  first.test.ts > works on macos
    AssertionError: expected false to be true // Object.is equality

    - Expected
    + Received

    - true
    + false

     ❯ first.test.ts:9:50
          7|
          8| test("works on macos", () => {
          9|   expect(process.env.TEST_LABEL_ENV === 'macos').toBe(true)
           |                                                  ^
         10| })
         11|

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯

     FAIL   macos  first.test.ts > works on linux
    AssertionError: expected false to be true // Object.is equality

    - Expected
    + Received

    - true
    + false

     ❯ first.test.ts:5:50
          3|
          4| test("works on linux", () => {
          5|   expect(process.env.TEST_LABEL_ENV === 'linux').toBe(true)
           |                                                  ^
          6| })
          7|

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯

    "
  `)
  expect(result.errorTree({ fileLabel: true })).toMatchInlineSnapshot(`
    {
      "first.test.ts (linux)": {
        "always good": "passed",
        "works on linux": "passed",
        "works on macos": [
          "expected false to be true // Object.is equality",
        ],
      },
      "first.test.ts (macos)": {
        "always good": "passed",
        "works on linux": [
          "expected false to be true // Object.is equality",
        ],
        "works on macos": "passed",
      },
      "second.test.ts (linux)": {
        "linux only": "passed",
      },
      "third.test.ts (macos)": {
        "macos only": "passed",
      },
    }
  `)
})

test('merge reports with projects and labels', async () => {
  const { root } = useTmpFS({
    'basic.test.ts': `
import { test, expect } from "vitest";

test("always good", () => {})

test("works on node", () => {
  expect(typeof window).toBe('undefined')
})

test("works on browser", () => {
  expect(typeof window).not.toBe('undefined')
})
`,
  })
  const baseConfig = (): RunVitestConfig => ({
    config: false,
    root,
    projects: [
      {
        test: {
          name: 'node',
          sequence: {
            groupOrder: 0,
          },
        },
      },
      {
        test: {
          name: 'browser',
          sequence: {
            groupOrder: 1,
          },
          browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            provider: playwright(),
            instances: [
              {
                browser: 'chromium',
              },
            ],
          },
        },
      },
    ],
  })
  const result1 = await runVitest({
    ...baseConfig(),
    reporters: [['blob', { label: 'linux' }]],
  })
  expect(result1.stderr).toMatchInlineSnapshot(`""`)
  expect(result1.errorTree({ project: true })).toMatchInlineSnapshot(`
    {
      "browser (chromium)": {
        "basic.test.ts": {
          "always good": "passed",
          "works on browser": "passed",
          "works on node": [
            "expected 'object' to be 'undefined' // Object.is equality",
          ],
        },
      },
      "node": {
        "basic.test.ts": {
          "always good": "passed",
          "works on browser": [
            "expected 'undefined' not to be 'undefined' // Object.is equality",
          ],
          "works on node": "passed",
        },
      },
    }
  `)
  const result2 = await runVitest({
    ...baseConfig(),
    reporters: [['blob', { label: 'macos' }]],
  })
  expect(result2.stderr).toMatchInlineSnapshot(`""`)
  expect(result2.errorTree({ project: true })).toMatchInlineSnapshot(`
    {
      "browser (chromium)": {
        "basic.test.ts": {
          "always good": "passed",
          "works on browser": "passed",
          "works on node": [
            "expected 'object' to be 'undefined' // Object.is equality",
          ],
        },
      },
      "node": {
        "basic.test.ts": {
          "always good": "passed",
          "works on browser": [
            "expected 'undefined' not to be 'undefined' // Object.is equality",
          ],
          "works on node": "passed",
        },
      },
    }
  `)
  const result = await runVitest({
    ...baseConfig(),
    mergeReports: resolve(root, '.vitest/blob'),
  })
  expect(trimReporterOutput(result.stdout)).toMatchInlineSnapshot(`
    "✓ |browser (chromium)|  linux  basic.test.ts > always good <time>
     × |browser (chromium)|  linux  basic.test.ts > works on node <time>
       → expected 'object' to be 'undefined' // Object.is equality
     ✓ |browser (chromium)|  linux  basic.test.ts > works on browser <time>
     ✓ |node|  linux  basic.test.ts > always good <time>
     ✓ |node|  linux  basic.test.ts > works on node <time>
     × |node|  linux  basic.test.ts > works on browser <time>
       → expected 'undefined' not to be 'undefined' // Object.is equality
     ✓ |browser (chromium)|  macos  basic.test.ts > always good <time>
     × |browser (chromium)|  macos  basic.test.ts > works on node <time>
       → expected 'object' to be 'undefined' // Object.is equality
     ✓ |browser (chromium)|  macos  basic.test.ts > works on browser <time>
     ✓ |node|  macos  basic.test.ts > always good <time>
     ✓ |node|  macos  basic.test.ts > works on node <time>
     × |node|  macos  basic.test.ts > works on browser <time>
       → expected 'undefined' not to be 'undefined' // Object.is equality

     Test Files  4 failed (4)
          Tests  4 failed | 8 passed (12)
           Seed  <seed>
       Duration  <time> (<breakdown>)
       Per blob  <time> <time>"
  `)
  expect(result.stderr).toMatchInlineSnapshot(`
    "
    ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 4 ⎯⎯⎯⎯⎯⎯⎯

     FAIL  |browser (chromium)|  linux  basic.test.ts > works on node
    AssertionError: expected 'object' to be 'undefined' // Object.is equality

    Expected: "undefined"
    Received: "object"

     ❯ basic.test.ts:7:25
          5|
          6| test("works on node", () => {
          7|   expect(typeof window).toBe('undefined')
           |                         ^
          8| })
          9|

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯

     FAIL  |node|  linux  basic.test.ts > works on browser
     FAIL  |node|  macos  basic.test.ts > works on browser
    AssertionError: expected 'undefined' not to be 'undefined' // Object.is equality
     ❯ basic.test.ts:11:29
          9|
         10| test("works on browser", () => {
         11|   expect(typeof window).not.toBe('undefined')
           |                             ^
         12| })
         13|

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯

     FAIL  |browser (chromium)|  macos  basic.test.ts > works on node
    AssertionError: expected 'object' to be 'undefined' // Object.is equality

    Expected: "undefined"
    Received: "object"

     ❯ basic.test.ts:7:25
          5|
          6| test("works on node", () => {
          7|   expect(typeof window).toBe('undefined')
           |                         ^
          8| })
          9|

    ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/3]⎯

    "
  `)
  expect(result.errorTree({ project: true, fileLabel: true })).toMatchInlineSnapshot(`
    {
      "browser (chromium)": {
        "basic.test.ts (linux)": {
          "always good": "passed",
          "works on browser": "passed",
          "works on node": [
            "expected 'object' to be 'undefined' // Object.is equality",
          ],
        },
        "basic.test.ts (macos)": {
          "always good": "passed",
          "works on browser": "passed",
          "works on node": [
            "expected 'object' to be 'undefined' // Object.is equality",
          ],
        },
      },
      "node": {
        "basic.test.ts (linux)": {
          "always good": "passed",
          "works on browser": [
            "expected 'undefined' not to be 'undefined' // Object.is equality",
          ],
          "works on node": "passed",
        },
        "basic.test.ts (macos)": {
          "always good": "passed",
          "works on browser": [
            "expected 'undefined' not to be 'undefined' // Object.is equality",
          ],
          "works on node": "passed",
        },
      },
    }
  `)
})

// currently file level meta is not inherited
test('label meta', async () => {
  const root = resolve(process.cwd(), `vitest-test-${crypto.randomUUID()}`)
  useFS(root, {
    'basic.test.ts': `
describe("top-suite", () => {
  test("inner-test", () => {})
})
test("top-test", () => {})
`,
  })
  const result = await runVitest({
    root,
    globals: true,
    reporters: [['blob', { label: 'windows' }]],
  })
  expect(result.stderr).toMatchInlineSnapshot(`""`)
  expect(result.errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "top-suite": {
          "inner-test": "passed",
        },
        "top-test": "passed",
      },
    }
  `)
  const tree = buildTestTree(
    result.results,
    (t) => ({ '@META': t.meta(), state: t.result().state }),
    (suite, children) => ({ '@META': suite.meta(), ...children }),
    (file, children) => ({ '@META': file.meta(), ...children }),
  )
  expect(tree).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "@META": {
          "__vitest_label__": "windows",
        },
        "top-suite": {
          "@META": {},
          "inner-test": {
            "@META": {},
            "state": "passed",
          },
        },
        "top-test": {
          "@META": {},
          "state": "passed",
        },
      },
    }
  `)
})

test('task meta values survive merge reports', async () => {
  const root = resolve(process.cwd(), `vitest-test-${crypto.randomUUID()}`)
  useFS(root, {
    'basic.test.ts': `
test("meta", ({ task }) => {
  const shared = { value: 1 }
  const cyclic = { name: "cyclic" }
  cyclic.self = cyclic
  Object.assign(task.meta, {
    map: new Map([["key", { value: 1 }]]),
    set: new Set([1, "two"]),
    date: new Date(0),
    error: new Error("boom"),
    object: { defined: 1, undefined: undefined },
    numbers: [NaN, Infinity, -Infinity, -0],
    shared: [shared, shared],
    cyclic,
  })
})
`,
  })
  const blobResult = await runVitest({
    root,
    globals: true,
    reporters: ['blob'],
  })
  expect(blobResult.stderr).toMatchInlineSnapshot(`""`)

  const result = await runVitest({
    root,
    mergeReports: path.join(root, '.vitest/blob'),
  })
  expect(result.stderr).toMatchInlineSnapshot(`""`)
  const testCase = result.results[0].children.at(0)
  if (testCase?.type !== 'test') {
    throw new Error('expected a test case')
  }
  const meta: Record<string, any> = testCase.meta()
  expect(meta).toMatchInlineSnapshot(`
    {
      "cyclic": {
        "name": "cyclic",
        "self": [Circular],
      },
      "date": 1970-01-01T00:00:00.000Z,
      "error": [Error: boom],
      "map": Map {
        "key" => {
          "value": 1,
        },
      },
      "numbers": [
        NaN,
        Infinity,
        -Infinity,
        -0,
      ],
      "object": {
        "defined": 1,
        "undefined": undefined,
      },
      "set": Set {
        1,
        "two",
      },
      "shared": [
        {
          "value": 1,
        },
        {
          "value": 1,
        },
      ],
    }
  `)
  expect(Object.hasOwn(meta.object, 'undefined')).toBe(true)
  expect(Object.is(meta.numbers[3], -0)).toBe(true)
  expect(meta.shared[0]).toBe(meta.shared[1])
  expect(meta.cyclic.self).toBe(meta.cyclic)
})

test('onTestRunEnd(testModules) are preserved from different test run roots', async () => {
  const root1 = resolve(process.cwd(), `vitest-test-${crypto.randomUUID()}`)
  const root2 = resolve(process.cwd(), `vitest-test-${crypto.randomUUID()}`)
  useFS(root1, {
    'basic.test.ts': `test("ok", () => {})`,
  })
  useFS(root2, {
    'basic.test.ts': `test("ok", () => {})`,
  })

  const result1 = await runVitest({
    root: root1,
    globals: true,
    reporters: [['blob', { label: 'linux' }]],
  })
  expect(result1.stderr).toMatchInlineSnapshot(`""`)
  expect(result1.errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "ok": "passed",
      },
    }
  `)

  const result2 = await runVitest({
    root: root2,
    globals: true,
    reporters: [['blob', { label: 'macos' }]],
  })
  expect(result2.stderr).toMatchInlineSnapshot(`""`)
  expect(result2.errorTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "ok": "passed",
      },
    }
  `)

  const blobDir1 = path.join(root1, '.vitest/blob')
  const blobDir2 = path.join(root2, '.vitest/blob')
  for (const filename of readdirSync(blobDir2)) {
    cpSync(path.join(blobDir2, filename), path.join(blobDir1, filename))
  }

  const result = await runVitest({
    root: root1,
    mergeReports: blobDir1,
  })
  expect(result.stderr).toMatchInlineSnapshot(`""`)
  // previously this was "1 passed" due to broken onTestRunEnd(testModules)
  expect(result.stdout).toContain('Test Files  2 passed')
  expect(result.errorTree({ fileLabel: true })).toMatchInlineSnapshot(`
    {
      "basic.test.ts (linux)": {
        "ok": "passed",
      },
      "basic.test.ts (macos)": {
        "ok": "passed",
      },
    }
  `)
})

async function writeBlob(content: MergeReport, filename: string): Promise<void> {
  const blob = stringifyBlob(version, content, undefined)

  const dir = dirname(filename)
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true })
  }

  await writeFile(filename, blob, 'utf-8')
}
