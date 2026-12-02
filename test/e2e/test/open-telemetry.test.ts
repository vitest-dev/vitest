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

  const callback = findSpan(spans, 'vitest.test.runner.test.callback', 'a')
  const callbackPath = spanPath(spans, callback)
  expect(callbackPath).toMatchInlineSnapshot(`
      [
        "vitest.test.runner.test.callback",
        "vitest.test.runner.run.test [a]",
        "vitest.test.runner.run.suite [suite]",
        "vitest.test.runner.run.spec",
        "vitest.test.runner.run.module",
        "vitest.test.runner.run",
        "vitest.runtime.run",
        "vitest.worker.run",
        "vitest.worker",
        "vitest.test_run",
        "vitest.start",
      ]
    `)

  if (pool.startsWith('vm')) {
    // the test file's @opentelemetry/api sees a separate globalThis in vm pools,
    // so it doesn't find the registered SDK
    expect(spans.filter((s) => s.name.startsWith('user:'))).toEqual([])
  } else {
    const inner = findSpan(spans, 'user:a:inner')
    expect(spanPath(spans, inner)).toEqual(['user:a:inner', 'user:a', ...callbackPath])
  }
})

test('exported spans with browser', { tags: ['browser'] }, async () => {
  const spans = await runSpanFixture('--config=vitest.browser.config.js')
  // without a zone context manager, the browser loses the active span across `await`
  const inner = findSpan(spans, 'user:a:inner')
  expect(spanPath(spans, inner)).toEqual(['user:a:inner'])
  expectSingleTrace(spans.filter((s) => s !== inner))

  expect(spanPath(spans, findSpan(spans, 'user:a'))).toMatchInlineSnapshot(`
    [
      "user:a",
      "vitest.test.runner.test.callback",
      "vitest.browser.tester.run",
      "vitest.browser.orchestrator.run",
      "vitest.browser.run",
      "vitest.browser",
      "vitest.test_run",
      "vitest.start",
    ]
  `)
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

function spanPath(spans: Span[], span: Span) {
  const byId = new Map(spans.map((s) => [s.id, s]))
  const path: string[] = []
  for (let s: Span | undefined = span; s; s = s.parent ? byId.get(s.parent) : undefined) {
    const name = s.attributes['vitest.test.name'] ?? s.attributes['vitest.suite.name']
    path.push(name ? `${s.name} [${name}]` : s.name)
  }
  return path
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
