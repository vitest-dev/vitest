import { preview } from '@vitest/browser-preview'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveTestConfig } from '#test-utils'

afterEach(() => {
  vi.unstubAllEnvs()
})

async function resolvedMaxWorkers(options: Parameters<typeof resolveTestConfig>[0]) {
  const { config } = await resolveTestConfig(options)
  return config.test.maxWorkers
}

describe('VITEST_MAX_WORKERS vs fileParallelism', () => {
  it('keeps maxWorkers at 1 when fileParallelism is false', async () => {
    vi.stubEnv('VITEST_MAX_WORKERS', '2')
    expect(await resolvedMaxWorkers({ fileParallelism: false })).toBe(1)
  })

  it('keeps maxWorkers at 1 when deprecated browser.fileParallelism is false', async () => {
    vi.stubEnv('VITEST_MAX_WORKERS', '2')
    expect(
      await resolvedMaxWorkers({
        browser: {
          enabled: true,
          provider: preview(),
          instances: [{ browser: 'chromium' }],
          fileParallelism: false,
        },
      }),
    ).toBe(1)
  })

  it('applies VITEST_MAX_WORKERS when fileParallelism is true', async () => {
    vi.stubEnv('VITEST_MAX_WORKERS', '2')
    expect(await resolvedMaxWorkers({ fileParallelism: true })).toBe(2)
  })

  it('CLI --maxWorkers does not override fileParallelism: false', async () => {
    expect(
      await resolvedMaxWorkers({
        fileParallelism: false,
        $cliOptions: { maxWorkers: 2 },
      }),
    ).toBe(1)
  })
})
