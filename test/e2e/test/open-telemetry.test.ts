import type { TestUserConfig } from 'vitest/node'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { playwright } from '@vitest/browser-playwright'
import { dirname, resolve } from 'pathe'
import { describe, expect, onTestFinished, test } from 'vitest'
import { parseCLI } from 'vitest/node'
import { resolveTestConfig, runVitest, runVitestCli } from '../../test-utils'

describe.for(['root', 'project'])('as a %s config', (type) => {
  test.for([
    { name: 'forks', pool: 'forks' },
    { name: 'threads', pool: 'threads' },
    { name: 'vmForks', pool: 'vmForks' },
    { name: 'vmThreads', pool: 'vmThreads' },
    {
      name: 'browser',
      browser: {
        enabled: true,
        provider: playwright(),
        headless: true,
        instances: [{ browser: 'chromium' as const }],
      },
    },
    {
      name: 'browser-sdk',
      browser: {
        enabled: true,
        provider: playwright(),
        headless: true,
        instances: [{ browser: 'chromium' as const }],
      },
    },
  ])("$name doesn't crash vitest", async (custom) => {
    const config: TestUserConfig = {
      ...custom,
      openTelemetry: {
        enabled: true,
        sdkPath: './otel.sdk.js',
        browserSdkPath: custom.name === 'browser-sdk' ? './otel.browser.sdk.js' : undefined,
      },
    }

    const { testTree, stderr } = await runVitest({
      // root needs to be set before vitest sets up,
      // but browser options need to be in the config already
      root: './fixtures/otel-tests',
      ...(type === 'root' ? config : { projects: [{ test: config }] }),
    })
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.ts": {
          "passes": "passed",
        },
      }
    `)
  })
})

test.for(['forks', 'threads', 'vmForks', 'vmThreads'])('exported spans with %s', async (pool) => {
  const spans = await runSpanFixture(`--pool=${pool}`)
  expectSingleTrace(spans)

  if (pool.startsWith('vm')) {
    // the test file's @opentelemetry/api sees a separate globalThis in vm pools,
    // so it doesn't find the registered SDK
    expect(spans.filter((s) => !s.name.startsWith('vitest.'))).toEqual([])
    const callback = findSpan(spans, 'vitest.test.runner.test.callback', 'my test')
    expect(formatUserPath(spans, callback)).toBe(
      'vitest.start > run.suite [my suite] > run.test [my test]',
    )
  } else {
    expect(formatUserPath(spans, findSpan(spans, 'my inner span'))).toBe(
      'vitest.start > run.suite [my suite] > run.test [my test] > my span > my inner span',
    )
  }
})

test('exported spans with browser', { tags: ['browser'] }, async () => {
  const spans = await runSpanFixture('--config=vitest.browser.config.js')
  // browsers have no async context, so the active span is lost across `await`
  const inner = findSpan(spans, 'my inner span')
  expect(formatUserPath(spans, inner)).toBe('my inner span')
  expectSingleTrace(spans.filter((s) => s !== inner))

  // browser mode parents every runner span to the tester span, so suites and tests don't nest
  expect(formatUserPath(spans, findSpan(spans, 'my span'))).toBe('vitest.start > my span')
})

// a separate process, because the SDK registers OTel globals in the main process
async function runSpanFixture(...args: string[]): Promise<Span[]> {
  const out = resolve(mkdtempSync(resolve(tmpdir(), 'vitest-otel-')), 'spans.jsonl')
  onTestFinished(() => rmSync(dirname(out), { recursive: true, force: true }))
  const { stderr, exitCode } = await runVitestCli(
    { nodeOptions: { env: { OTEL_SPANS_OUT: out } } },
    'run',
    '--root',
    'fixtures/otel-spans',
    ...args,
  )
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  return readFileSync(out, 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

interface Span {
  name: string
  traceId: string
  id: string
  parent?: string
  attributes: Record<string, unknown>
}

// spans from workers and the browser join the trace that `vitest.start` begins in the main process
function expectSingleTrace(spans: Span[]) {
  const ids = new Set(spans.map((s) => s.id))
  expect(new Set(spans.map((s) => s.traceId)).size).toBe(1)
  expect(spans.filter((s) => !s.parent || !ids.has(s.parent)).map((s) => s.name)).toEqual([
    'vitest.start',
  ])
}

function findSpan(spans: Span[], name: string, testName?: string) {
  const span = spans.find(
    (s) =>
      s.name === name &&
      (testName === undefined ||
        spans.find((p) => p.id === s.parent)?.attributes['vitest.test.name'] === testName),
  )
  expect(span, name).toBeDefined()
  return span!
}

function formatUserPath(spans: Span[], span: Span) {
  const byId = new Map(spans.map((s) => [s.id, s]))
  const path: string[] = []
  for (let s: Span | undefined = span; s; s = s.parent ? byId.get(s.parent) : undefined) {
    if (s.name === 'vitest.start' || !s.name.startsWith('vitest.')) {
      path.unshift(s.name)
    } else if (s.name === 'vitest.test.runner.run.suite') {
      path.unshift(`run.suite [${s.attributes['vitest.suite.name']}]`)
    } else if (s.name === 'vitest.test.runner.run.test') {
      path.unshift(`run.test [${s.attributes['vitest.test.name']}]`)
    }
  }
  return path.join(' > ')
}

describe('deprecated experimental.openTelemetry', () => {
  const sdkPath = pathToFileURL(resolve('./otel.sdk.js')).href

  test('is used as openTelemetry with one warning, also with projects', async () => {
    const { config, stderr } = await resolveTestConfig({
      experimental: {
        openTelemetry: { enabled: true, sdkPath: './otel.sdk.js' },
      },
      projects: [{ test: { name: 'node' } }, { test: { name: 'edge' } }],
    })
    expect(stderr).toMatchInlineSnapshot(`
      " DEPRECATED  \`experimental.openTelemetry\` is deprecated. Use the top-level \`openTelemetry\` option instead.
      "
    `)
    expect(config.test.openTelemetry).toEqual({ enabled: true, sdkPath })
    expect(config.test.resolvedProjects.map((p) => p.projectConfig.openTelemetry)).toEqual([
      { enabled: true, sdkPath },
      { enabled: true, sdkPath },
    ])
  })

  test('warns when only a project sets it', async () => {
    const { config, stderr } = await resolveTestConfig({
      projects: [
        {
          test: {
            name: 'node',
            experimental: {
              openTelemetry: { enabled: true, sdkPath: './otel.sdk.js' },
            },
          },
        },
        { test: { name: 'edge' } },
      ],
    })
    expect(stderr).toMatchInlineSnapshot(`
      " DEPRECATED  \`experimental.openTelemetry\` is deprecated. Use the top-level \`openTelemetry\` option instead.
      "
    `)
    expect(config.test.openTelemetry).toBeUndefined()
    expect(config.test.resolvedProjects.map((p) => p.projectConfig.openTelemetry)).toEqual([
      { enabled: true, sdkPath },
      undefined,
    ])
  })

  test('openTelemetry overrides its values', async () => {
    const { config, stderr } = await resolveTestConfig({
      $cliOptions: parseCLI('vitest --openTelemetry').options,
      experimental: {
        openTelemetry: { enabled: false, sdkPath: './otel.sdk.js' },
      },
    })
    expect(stderr).toMatchInlineSnapshot(`
      " DEPRECATED  \`experimental.openTelemetry\` is deprecated. Use the top-level \`openTelemetry\` option instead.
      "
    `)
    expect(config.test.openTelemetry).toEqual({ enabled: true, sdkPath })
  })
})
