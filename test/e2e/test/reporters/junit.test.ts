import type { RunnerTaskResult, RunnerTestCase, RunnerTestFile, RunnerTestSuite } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { expect, test, TestRunner } from 'vitest'
import { rolldownVersion } from 'vitest/node'
import { runInlineTests, runVitest, runVitestCli } from '#test-utils'
import { getDuration } from '../../../../packages/vitest/src/node/reporters/junit'

const root = resolve(import.meta.dirname, '../../fixtures/reporters')

// the test an unhandled error names depends on the Node version, see current-test-context.test.ts
function stripErrorTestName(xml: string) {
  return xml
    .replace(/^The last test to run before this error was .*\n(- .*\n){2}/gm, '')
    .replace(/^This error was thrown by the (test|suite) .*\n/gm, '')
}

function readJunitReport(reportRoot: string) {
  return readFileSync(resolve(reportRoot, '.vitest/junit/output.xml'), 'utf-8')
}

test('calc the duration used by junit', () => {
  const result: RunnerTaskResult = { state: 'pass', duration: 0 }
  const file: RunnerTestFile = TestRunner.createFileTask('/test.ts', '/', 'test')
  const suiteName = 'suite'
  const suite: RunnerTestSuite = {
    id: '1_0',
    type: 'suite',
    name: suiteName,
    fullName: `${file.fullName} > ${suiteName}`,
    fullTestName: `${file.fullTestName} > ${suiteName}`,
    mode: 'run',
    tasks: [],
    file,
    meta: {},
  }
  const taskName = 'timeout'
  const task: RunnerTestCase = {
    id: '1_0_0',
    type: 'test',
    name: taskName,
    fullName: `${suite.fullName} > ${suiteName}`,
    fullTestName: `${suite.fullTestName} > ${suiteName}`,
    mode: 'run',
    result,
    annotations: [],
    artifacts: [],
    file,
    timeout: 0,
    context: null as any,
    suite,
    meta: {},
    benchmarks: [],
  }
  file.tasks = [suite]
  suite.tasks = [task]
  expect(getDuration(task)).toBe('0')
  result.duration = 0.12
  expect(getDuration(task)).toBe('0.00012')
  result.duration = 12
  expect(getDuration(task)).toBe('0.012')
  result.duration = 12.01
  expect(getDuration(task)).toBe('0.01201')
  result.duration = 12000
  expect(getDuration(task)).toBe('12')
  result.duration = 12001
  expect(getDuration(task)).toBe('12.001')
})

test('emits <failure> if a test has a syntax error', async () => {
  const { ctx } = await runVitest({ reporters: 'junit', root }, ['with-syntax-error'])

  const xml = stabilizeReport(readJunitReport(ctx!.config.root))

  expect(xml).toContain(
    '<testsuite name="with-syntax-error.test.js" timestamp="..." hostname="..." tests="1" failures="1" errors="0" skipped="0" time="...">',
  )
  expect(xml).toContain('<failure')
})

test('emits <failure> when beforeAll/afterAll failed', async () => {
  const { ctx } = await runVitest({
    reporters: 'junit',
    root: './fixtures/reporters/suite-hook-failure',
  })

  const xml = stabilizeReport(readJunitReport(ctx!.config.root))

  expect(xml).toMatchSnapshot()
})

test('time', async () => {
  const { ctx } = await runVitest({ reporters: 'junit', root: './fixtures/reporters/duration' })

  const xml = stabilizeReportWOTime(readJunitReport(ctx!.config.root))

  const fastTestRegex =
    /<testcase classname="basic\.test\.ts" name="fast" time="(?<floatNumber>[\d.]+)">/
  const fastTestTime = matchJunitTime(xml, fastTestRegex)
  expect(fastTestTime).toBeGreaterThan(0)

  const slowTestRegex =
    /<testcase classname="basic\.test\.ts" name="slow" time="(?<floatNumber>[\d.]+)">/
  const slowTestTime = matchJunitTime(xml, slowTestRegex)
  expect(slowTestTime).toBeGreaterThan(0.2)

  const testsuiteRegex =
    /<testsuite name="basic\.test\.ts" timestamp="\.\.\." hostname="\.\.\." tests="2" failures="0" errors="0" skipped="0" time="(?<floatNumber>[\d.]+)">/
  const testsuiteTime = matchJunitTime(xml, testsuiteRegex)
  expect(testsuiteTime).toBeCloseTo(fastTestTime + slowTestTime, 1)

  const testsuitesRegex =
    /<testsuites name="vitest tests" tests="2" failures="0" errors="0" time="(?<floatNumber>[\d.]+)">/
  const testsuitesTime = matchJunitTime(xml, testsuitesRegex)
  expect(testsuitesTime).toBeCloseTo(testsuiteTime, 1)
})

test('format error', async () => {
  const { ctx } = await runVitest({ reporters: 'junit', root }, ['error.test.ts'])
  expect(stripErrorTestName(stabilizeReport(readJunitReport(ctx!.config.root)))).toMatchSnapshot()
})

test('strips ANSI sequences from the failure message attribute', async () => {
  const { root } = await runInlineTests(
    {
      'ansi.test.ts': /* ts */ `
        import { test } from 'vitest'

        test('ansi', () => {
          throw new Error('\\x1b[36m<body>\\x1b[39m')
        })
      `,
    },
    { reporters: 'junit' },
  )

  expect(stabilizeReport(readJunitReport(root))).toMatchInlineSnapshot(`
    "<?xml version="1.0" encoding="UTF-8" ?>
    <testsuites name="vitest tests" tests="1" failures="1" errors="0" time="...">
        <testsuite name="ansi.test.ts" timestamp="..." hostname="..." tests="1" failures="1" errors="0" skipped="0" time="...">
            <testcase classname="ansi.test.ts" name="ansi" time="...">
                <failure message="&lt;body&gt;" type="Error">
    Error: &lt;body&gt;
     ❯ ansi.test.ts:5:17
                </failure>
            </testcase>
        </testsuite>
    </testsuites>
    "
  `)
})

test('write testsuite name relative to root config', async () => {
  const { ctx } = await runVitest({
    reporters: 'junit',
    root: './fixtures/reporters/better-testsuite-name',
  })

  const xml = stabilizeReport(readJunitReport(ctx!.config.root))

  expect(xml).toContain(
    '<testsuite name="space-1/test/base.test.ts" timestamp="..." hostname="..." tests="1" failures="0" errors="0" skipped="0" time="...">',
  )
  expect(xml).toContain(
    '<testsuite name="space-2/test/base.test.ts" timestamp="..." hostname="..." tests="1" failures="0" errors="0" skipped="0" time="...">',
  )
})

test('options.suiteName changes name property', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { suiteName: 'some-custom-suiteName' }]],
    root: './fixtures/reporters/default',
    include: ['a.test.ts'],
  })

  const xml = stabilizeReport(readJunitReport(ctx!.config.root))

  expect(xml).not.toContain('<testsuites name="vitest tests"')
  expect(xml).toContain('<testsuites name="some-custom-suiteName"')
})

test('prints report to stdout when stdout option is set', async () => {
  const { stdout } = await runVitest({
    reporters: [['junit', { stdout: true }]],
    root,
    include: ['ok.test.ts'],
  })
  const xml = stabilizeReport(stdout)
  expect(xml).toMatchInlineSnapshot(`
    "<?xml version="1.0" encoding="UTF-8" ?>
    <testsuites name="vitest tests" tests="1" failures="0" errors="0" time="...">
        <testsuite name="ok.test.ts" timestamp="..." hostname="..." tests="1" failures="0" errors="0" skipped="0" time="...">
            <testcase classname="ok.test.ts" name="ok" time="...">
            </testcase>
        </testsuite>
    </testsuites>
    "
  `)
})

function stabilizeReport(report: string) {
  let normalized = report.replaceAll(/(timestamp|hostname|time)=".*?"/g, '$1="..."')
  // rolldown's source map for the inline async IIFE on error.test.ts:16 anchors
  // one column later than rollup's; align to rollup so the snapshot stays bundler-agnostic.
  if (rolldownVersion) {
    normalized = normalized.replaceAll(' ❯ error.test.ts:16:29', ' ❯ error.test.ts:16:28')
  }
  return normalized
}

function stabilizeReportWOTime(report: string) {
  return report.replaceAll(/(timestamp|hostname)=".*?"/g, '$1="..."')
}

function matchJunitTime(xml: string, regex: RegExp) {
  const match = xml.match(regex)
  expect(match).not.toBeNull()
  const time = Number.parseFloat(match!.groups!.floatNumber)
  expect(time).toBeGreaterThanOrEqual(0)
  return time
}

test.each([true, false])('includeConsoleOutput %s', async (t) => {
  const { ctx } = await runVitest({
    reporters: [['junit', { includeConsoleOutput: t }]],
    root,
    include: ['console-simple.test.ts'],
  })
  expect(stabilizeReport(readJunitReport(ctx!.config.root))).matchSnapshot()
})

test.each([true, false])('addFileAttribute %s', async (t) => {
  const { ctx } = await runVitest({
    reporters: [['junit', { addFileAttribute: t }]],
    root,
    include: ['ok.test.ts'],
  })
  expect(stabilizeReport(readJunitReport(ctx!.config.root))).matchSnapshot()
})

test('many errors without warning', async () => {
  const manyErrorsRoot = resolve(import.meta.dirname, '../../fixtures/reporters/many-errors')
  const result = await runVitestCli('run', '--reporter=junit', '--root', manyErrorsRoot)
  const xml = stabilizeReport(readJunitReport(manyErrorsRoot))
  expect(xml.split('\n')[1]).toMatchInlineSnapshot(
    `"<testsuites name="vitest tests" tests="20" failures="20" errors="0" time="...">"`,
  )
  expect(result.stderr).not.toContain('MaxListenersExceededWarning')
  expect(result.exitCode).not.toBe(0)
})

test('CLI reporter option preserves config file options', async () => {
  const cliOptionsRoot = resolve(import.meta.dirname, '../../fixtures/reporters/junit-cli-options')
  await runVitestCli('run', '--reporter=junit', '--root', cliOptionsRoot)

  const xml = stabilizeReport(readJunitReport(cliOptionsRoot))

  // Verify that suiteName from config is preserved
  expect(xml).not.toContain('<testsuites name="vitest tests"')
  expect(xml).toContain('<testsuites name="custom-suite-name"')

  // Verify that addFileAttribute from config is preserved
  expect(xml).toContain('file="')
})

test('suiteNameTemplate string uses {title} (first top-level describe)', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { suiteNameTemplate: '{title}' }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  expect(xml).toMatchInlineSnapshot(`
    "<?xml version="1.0" encoding="UTF-8" ?>
    <testsuites name="vitest tests" tests="4" failures="0" errors="0" time="...">
        <testsuite name="MyModule" timestamp="..." hostname="..." tests="4" failures="0" errors="0" skipped="0" time="...">
            <testcase classname="sample.test.ts" name="MyModule &gt; feature A &gt; works correctly" time="...">
            </testcase>
            <testcase classname="sample.test.ts" name="MyModule &gt; feature A &gt; handles edge case" time="...">
            </testcase>
            <testcase classname="sample.test.ts" name="MyModule &gt; top-level in describe" time="...">
            </testcase>
            <testcase classname="sample.test.ts" name="top-level test" time="...">
            </testcase>
        </testsuite>
    </testsuites>
    "
  `)
})

test('suiteNameTemplate string uses {basename}', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { suiteNameTemplate: '{basename}' }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  expect(xml).toContain('<testsuite name="sample.test.ts"')
})

test('suiteNameTemplate function', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { suiteNameTemplate: (vars: any) => `custom:${vars.title}` }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  // {title} resolves to the first top-level describe block name
  expect(xml).toContain('<testsuite name="custom:MyModule"')
})

test('titleTemplate {title} gives leaf test name only', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { titleTemplate: '{title}' }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  expect(xml).toMatchInlineSnapshot(`
    "<?xml version="1.0" encoding="UTF-8" ?>
    <testsuites name="vitest tests" tests="4" failures="0" errors="0" time="...">
        <testsuite name="sample.test.ts" timestamp="..." hostname="..." tests="4" failures="0" errors="0" skipped="0" time="...">
            <testcase classname="sample.test.ts" name="works correctly" time="...">
            </testcase>
            <testcase classname="sample.test.ts" name="handles edge case" time="...">
            </testcase>
            <testcase classname="sample.test.ts" name="top-level in describe" time="...">
            </testcase>
            <testcase classname="sample.test.ts" name="top-level test" time="...">
            </testcase>
        </testsuite>
    </testsuites>
    "
  `)
})

test('titleTemplate {classname} {title} with ancestorSeparator', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { titleTemplate: '{classname} > {title}', ancestorSeparator: ' > ' }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  // classname = ancestor path, title = leaf name – combined they match the default
  // Note: > in attribute values is XML-escaped to &gt;
  expect(xml).toContain('name="MyModule &gt; feature A &gt; works correctly"')
  expect(xml).toContain('name="MyModule &gt; top-level in describe"')
  // top-level test has empty classname, so template starts with " > title"
  expect(xml).toContain('name=" &gt; top-level test"')
})

test('titleTemplate function', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { titleTemplate: (vars: any) => `[${vars.suitename}] ${vars.title}` }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  expect(xml).toContain('name="[MyModule] works correctly"')
  expect(xml).toContain('name="[MyModule] handles edge case"')
  expect(xml).toContain('name="[MyModule] top-level in describe"')
  expect(xml).toContain('name="[] top-level test"')
})

test('classnameTemplate {classname} gives ancestor describe path', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { classnameTemplate: '{classname}' }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  // Note: > in attribute values is XML-escaped to &gt;
  expect(xml).toContain('classname="MyModule &gt; feature A"')
  expect(xml).toContain('classname="MyModule"')
  expect(xml).toContain('classname=""')
})

test('classnameTemplate {basename} gives file basename', async () => {
  const root = resolve(import.meta.dirname, '../../fixtures/reporters/better-testsuite-name')
  const { ctx } = await runVitest({
    reporters: [['junit', { classnameTemplate: '{basename}' }]],
    root,
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  // Relative path would be "space-1/test/base.test.ts" but basename is just "base.test.ts"
  expect(xml).not.toContain('classname="space-1/test/base.test.ts"')
  expect(xml).toContain('classname="base.test.ts"')
})

test('classnameTemplate {suitename} gives top-level describe name', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { classnameTemplate: '{suitename}' }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  expect(xml).toContain('classname="MyModule"')
  // top-level test has no suitename
  expect(xml).toContain('classname=""')
})

test('ancestorSeparator changes separator in default testcase name', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { ancestorSeparator: ' \u203A ' }]],
    root: './fixtures/reporters/junit-options',
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  expect(xml).toContain('name="MyModule \u203A feature A \u203A works correctly"')
  expect(xml).not.toContain('name="MyModule &gt; feature A &gt; works correctly"')
})

test('stackTrace set to false omits stack trace content from failure', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { stackTrace: false }]],
    root,
    include: ['error.test.ts'],
  })
  const xml = stabilizeReport(readJunitReport(ctx!.config.root))
  // failure elements are present but their text content (stack trace) is absent
  expect(xml).toContain('<failure')
  expect(xml).not.toContain('❯ error.test.ts')
})

test('showCodeFrame set to true includes code frame in failure', async () => {
  const { root } = await runInlineTests(
    {
      'code-frame.test.ts': /* ts */ `
        import { expect, test } from 'vitest'

        test('fails with code frame', () => {
          expect(1).toBe(2)
        })
      `,
    },
    {
      reporters: [['junit', { showCodeFrame: true }]],
    },
  )

  expect(stabilizeReport(readJunitReport(root))).toMatchInlineSnapshot(`
    "<?xml version="1.0" encoding="UTF-8" ?>
    <testsuites name="vitest tests" tests="1" failures="1" errors="0" time="...">
        <testsuite name="code-frame.test.ts" timestamp="..." hostname="..." tests="1" failures="1" errors="0" skipped="0" time="...">
            <testcase classname="code-frame.test.ts" name="fails with code frame" time="...">
                <failure message="expected 1 to be 2 // Object.is equality" type="AssertionError">
    AssertionError: expected 1 to be 2 // Object.is equality

    - Expected
    + Received

    - 2
    + 1

     ❯ code-frame.test.ts:5:21
          3|
          4|         test(&apos;fails with code frame&apos;, () =&gt; {
          5|           expect(1).toBe(2)
           |                     ^
          6|         })
          7|
                </failure>
            </testcase>
        </testsuite>
    </testsuites>
    "
  `)
})

test('emits one <testcase> per unhandled error and titles them by error.type', async () => {
  const { ctx } = await runVitest({
    reporters: 'junit',
    root: './fixtures/reporters/unhandled-errors-multi',
  })
  expect(stripErrorTestName(stabilizeReport(readJunitReport(ctx!.config.root)))).toMatchSnapshot()
})

test('resolves unhandled errors to the owning project in a multi-project workspace', async () => {
  const { ctx } = await runVitest({
    reporters: [['junit', { addFileAttribute: true }]],
    root: './fixtures/reporters/unhandled-errors-multi-project',
  })
  expect(stripErrorTestName(stabilizeReport(readJunitReport(ctx!.config.root)))).toMatchSnapshot()
})
