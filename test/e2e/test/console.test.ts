import { relative, resolve } from 'pathe'
import { expect, test } from 'vitest'
import { DefaultReporter } from 'vitest/node'
import { runInlineTests, runVitest, ts } from '../../test-utils'

test('can run custom pools with Vitest', async () => {
  const reporter = new DefaultReporter()
  const vitest = await runVitest({
    root: './fixtures/console',
    reporters: [
      {
        onInit(ctx) {
          reporter.onInit(ctx as any)
        },
        onUserConsoleLog(ctx) {
          reporter.onUserConsoleLog(ctx)
        },
      },
    ],
  })
  // removed the banner with version and timestamp
  expect(vitest.stdout.split('\n').slice(2).join('\n')).toMatchInlineSnapshot(`
    "
    stdout | trace.test.ts > logging to stdout
    log with trace
     ❯ trace.test.ts:4:11

    stdout | trace.test.ts > logging to stdout
    info with trace
     ❯ trace.test.ts:5:11

    stdout | trace.test.ts > logging to stdout
    debug with trace
     ❯ trace.test.ts:6:11

    stdout | trace.test.ts > logging to stdout
    { hello: 'from dir with trace' }
     ❯ trace.test.ts:7:11

    "
  `)
  const stderrArray = vitest.stderr.split('\n')
  // remove stack trace
  const stderr = stderrArray.slice(0, -14).join('\n')
  const stackStderr = stderrArray.slice(-14).join('\n')
  expect(stderr).toMatchInlineSnapshot(`
    "stderr | trace.test.ts > logging to stdout
    warn with trace
     ❯ trace.test.ts:8:11

    stderr | trace.test.ts > logging to stdout
    Assertion failed: assert with trace
     ❯ trace.test.ts:9:11

    stderr | trace.test.ts > logging to stdout
    error with trace
     ❯ trace.test.ts:10:11
    "
  `)
  // shows built-in stack because we don't intercept it, but doesn't show the new one
  expect(stackStderr).toMatch('Trace: trace with trace')
  expect(stackStderr).toMatch('trace.test.ts:11:11')
  expect(stackStderr).toMatch('   at ')
  expect(stackStderr).not.toMatch('❯ ')
  if (process.platform !== 'win32') {
    const root = resolve(process.cwd(), '../..')
    const trace = stackStderr
      .replace(new RegExp(root, 'g'), '<root>')
      .replace(/\d+:\d+/g, 'ln:cl')
      .split('\n')
      .slice(0, 3)
      .join('\n')
    expect(trace).toMatchInlineSnapshot(`
      "stderr | trace.test.ts > logging to stdout
      Trace: trace with trace
          at <root>/test/e2e/fixtures/console/trace.test.ts:ln:cl"
    `)
  }
})

test('onConsoleLog receives the entity', async () => {
  const logs: {
    log: string
    type: 'stderr' | 'stdout'
    entity: { type: string; name: string } | undefined
  }[] = []
  const { stderr } = await runInlineTests(
    {
      'basic.test.ts': `
    console.log('module')

    describe('suite', () => {
      beforeAll(() => {
        console.log('suite')
      })

      test('test', () => {
        console.log('test')
      })
    })
    `,
    },
    {
      globals: true,
      onConsoleLog(log, type, entity) {
        logs.push({
          log,
          type,
          entity: entity
            ? {
                type: entity.type,
                name:
                  entity.type === 'module'
                    ? relative(entity.project.config.root, entity.moduleId)
                    : entity.name,
              }
            : undefined,
        })
      },
    },
  )
  expect(stderr).toBe('')
  expect(logs).toMatchInlineSnapshot(`
    [
      {
        "entity": {
          "name": "basic.test.ts",
          "type": "module",
        },
        "log": "module
    ",
        "type": "stdout",
      },
      {
        "entity": {
          "name": "suite",
          "type": "suite",
        },
        "log": "suite
    ",
        "type": "stdout",
      },
      {
        "entity": {
          "name": "test",
          "type": "test",
        },
        "log": "test
    ",
        "type": "stdout",
      },
    ]
  `)
})

// https://github.com/vitest-dev/vitest/issues/11153
test('console log sent while the worker closes is not reported as an error', async () => {
  const { stderr, testTree } = await runInlineTests(
    {
      'late-log.test.ts': ts`
      import { test } from 'vitest'

      test('logs and leaks an interval', () => {
        console.log('log inside the test')
        let ticks = 0
        const interval = setInterval(() => {
          console.log('log after the test')
          if (++ticks === 50) {
            clearInterval(interval)
          }
        }, 2)
      })
    `,
    },
    {
      reporters: [
        'verbose',
        {
          async onUserConsoleLog() {
            // keep every log pending, so the worker closes while the late logs wait for an answer
            await new Promise((resolve) => setTimeout(resolve, 20))
          },
        },
      ],
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "late-log.test.ts": {
        "logs and leaks an interval": "passed",
      },
    }
  `)
})

test.for(['threads', 'vmThreads'])(
  'console logs have the attempt that printed them in %s',
  async (pool) => {
    const logs: string[] = []
    const { stderr, testTree } = await runInlineTests(
      {
        'basic.test.ts': ts`
      import { aroundEach, beforeAll, beforeEach, afterEach, expect, test as base } from 'vitest'

      const test = base.extend('fixture', async ({}, { onCleanup }) => {
        onCleanup(() => console.log('fixture teardown'))
      })

      beforeAll(() => {
        console.log('beforeAll')
      })

      aroundEach(async (runTest) => {
        console.log('aroundEach')
        await runTest()
      })

      beforeEach(() => {
        console.log('beforeEach')
      })

      afterEach(() => {
        console.error('afterEach')
      })

      let retries = 0
      test('retry', { retry: 2 }, ({ fixture }) => {
        console.log('test')
        expect(++retries).toBe(3)
      })

      let repeats = 0
      test('repeats', { repeats: 1, retry: 1 }, ({ fixture }) => {
        console.log('test')
        expect(++repeats % 2).toBe(0)
      })
    `,
      },
      {
        pool,
        reporters: [
          {
            onUserConsoleLog(log) {
              logs.push(`${log.repeatIndex}/${log.retryIndex} ${log.type} ${log.content.trim()}`)
            },
          },
        ],
      },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "repeats": "passed",
        "retry": "passed",
      },
    }
  `)
    expect(logs).toMatchInlineSnapshot(`
    [
      "undefined/undefined stdout beforeAll",
      "0/0 stdout aroundEach",
      "0/0 stdout beforeEach",
      "0/0 stdout test",
      "0/0 stderr afterEach",
      "0/0 stdout fixture teardown",
      "0/1 stdout aroundEach",
      "0/1 stdout beforeEach",
      "0/1 stdout test",
      "0/1 stderr afterEach",
      "0/1 stdout fixture teardown",
      "0/2 stdout aroundEach",
      "0/2 stdout beforeEach",
      "0/2 stdout test",
      "0/2 stderr afterEach",
      "0/2 stdout fixture teardown",
      "0/0 stdout aroundEach",
      "0/0 stdout beforeEach",
      "0/0 stdout test",
      "0/0 stderr afterEach",
      "0/0 stdout fixture teardown",
      "0/1 stdout aroundEach",
      "0/1 stdout beforeEach",
      "0/1 stdout test",
      "0/1 stderr afterEach",
      "0/1 stdout fixture teardown",
      "1/0 stdout aroundEach",
      "1/0 stdout beforeEach",
      "1/0 stdout test",
      "1/0 stderr afterEach",
      "1/0 stdout fixture teardown",
      "1/1 stdout aroundEach",
      "1/1 stdout beforeEach",
      "1/1 stdout test",
      "1/1 stderr afterEach",
      "1/1 stdout fixture teardown",
    ]
  `)
  },
)
