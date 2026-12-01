import type { TestUserConfig } from 'vitest/node'
import { pathToFileURL } from 'node:url'
import { playwright } from '@vitest/browser-playwright'
import { resolve } from 'pathe'
import { describe, expect, test } from 'vitest'
import { parseCLI } from 'vitest/node'
import { resolveTestConfig, runVitest } from '../../test-utils'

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
