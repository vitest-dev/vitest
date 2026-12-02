import type { TestUserConfig } from 'vitest/node'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { playwright } from '@vitest/browser-playwright'
import { resolve } from 'pathe'
import { describe, expect, test } from 'vitest'
import { parseCLI } from 'vitest/node'
import { resolveTestConfig, runVitest, runVitestCli, useTmpFS } from '../../test-utils'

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

describe('exported spans', () => {
  const sdk = /* js */ `
import { appendFileSync } from 'node:fs'
import { NodeSDK } from '@opentelemetry/sdk-node'

const out = new URL('./spans.jsonl', import.meta.url)
const sdk = new NodeSDK({
  spanProcessors: [{
    onStart() {},
    onEnd(span) {
      appendFileSync(out, JSON.stringify({
        name: span.name,
        traceId: span.spanContext().traceId,
        id: span.spanContext().spanId,
        parent: span.parentSpanContext?.spanId,
        attributes: span.attributes,
      }) + '\\n')
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  }],
})
sdk.start()
export default sdk
`

  const testFile = /* js */ `
import { trace } from '@opentelemetry/api'
import { beforeEach, describe, test } from 'vitest'

const tracer = trace.getTracer('user')

beforeEach(() => {})

describe('suite', () => {
  test('a', async () => {
    await tracer.startActiveSpan('user:a', async (span) => {
      await new Promise(r => setTimeout(r, 10))
      tracer.startSpan('user:a:inner').end()
      span.end()
    })
  })
})

test('b', () => {})
`

  test.for(['forks', 'threads'])('%s', async (pool) => {
    const { root } = useTmpFS({
      'otel.sdk.js': sdk,
      'basic.test.js': testFile,
      'vitest.config.js': { test: { openTelemetry: { enabled: true, sdkPath: './otel.sdk.js' } } },
    })
    // a separate process, because the SDK registers OTel globals in the main process
    const { stderr, exitCode } = await runVitestCli('run', '--root', root, `--pool=${pool}`)
    expect(stderr).toBe('')
    expect(exitCode).toBe(0)

    const spans: Span[] = readFileSync(resolve(root, 'spans.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1)
    expect(printSpanTree(spans).replaceAll(`.${pool}.`, '.<pool>.')).toMatchInlineSnapshot(`
      "vitest.start
        vitest.config.resolve_include_glob
          vitest.config.resolve_include_project
        vitest.coverage.init
        vitest.test_run
          vitest.worker
            vitest.<pool>.start
            vitest.<pool>.stop
            vitest.worker.run
              vitest.runtime.run
                vitest.runtime.coverage.start
                vitest.runtime.coverage.stop
                vitest.runtime.global_env
                vitest.runtime.runner
                vitest.runtime.snapshot.environment
                vitest.test.runner.run
                  vitest.test.runner.run.module
                    vitest.test.runner.collect_spec
                    vitest.test.runner.run.spec
                      vitest.test.runner.run.suite [suite]
                        vitest.test.runner.run.test [a]
                          vitest.test.runner.test.afterEach
                          vitest.test.runner.test.beforeEach
                          vitest.test.runner.test.callback
                            user:a
                              user:a:inner
                          vitest.test.runner.test.cleanup
                        vitest.test.runner.suite.afterAll
                        vitest.test.runner.suite.beforeAll
                      vitest.test.runner.run.test [b]
                        vitest.test.runner.test.afterEach
                        vitest.test.runner.test.beforeEach
                        vitest.test.runner.test.callback
                        vitest.test.runner.test.cleanup
                      vitest.test.runner.suite.afterAll
                      vitest.test.runner.suite.beforeAll
            vitest.worker.start
              vitest.runtime.setup
                vitest.runtime.environment.setup
              vitest.runtime.traces
            vitest.worker.stop
              vitest.runtime.teardown
                vitest.runtime.environment.teardown"
    `)
  })
})

interface Span {
  name: string
  traceId: string
  id: string
  parent?: string
  attributes: Record<string, unknown>
}

// siblings are sorted so that completion order doesn't change the output,
// and module spans are left out because they depend on the import graph
function printSpanTree(spans: Span[]) {
  const ids = new Set(spans.map((s) => s.id))
  const children = Map.groupBy(spans, (s) => (s.parent && ids.has(s.parent) ? s.parent : 'root'))
  const lines: string[] = []
  function print(parent: string, depth: number) {
    const labeled = (children.get(parent) ?? [])
      .filter((s) => !s.name.startsWith('vitest.module.'))
      .map((s) => {
        const name = s.attributes['vitest.test.name'] ?? s.attributes['vitest.suite.name']
        return { span: s, label: name ? `${s.name} [${name}]` : s.name }
      })
      .sort((a, b) => a.label.localeCompare(b.label))
    for (const { span, label } of labeled) {
      lines.push('  '.repeat(depth) + label)
      print(span.id, depth + 1)
    }
  }
  print('root', 0)
  return lines.join('\n')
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
