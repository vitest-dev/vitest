import { beforeEach, describe, expect, it, vi } from 'vitest'

describe('setupCommonEnv', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('retries globals import once on transient failure and only marks globalSetup after success', async () => {
    const registerApiGlobally = vi.fn()
    let attempts = 0

    vi.doMock('../../../packages/vitest/src/integrations/globals.js', () => {
      attempts++
      if (attempts === 1) {
        return Promise.reject(new TypeError('error loading dynamically imported module'))
      }
      return { registerApiGlobally }
    })

    const { setupCommonEnv } = await import('../../../packages/vitest/src/runtime/setup-common.js')
    await setupCommonEnv({ globals: true, defines: {} } as any)

    expect(attempts).toBe(2)
    expect(registerApiGlobally).toHaveBeenCalledTimes(1)
  })

  it('does not mark globalSetup when both attempts fail', async () => {
    const registerApiGlobally = vi.fn()
    let attempts = 0

    vi.doMock('../../../packages/vitest/src/integrations/globals.js', () => {
      attempts++
      if (attempts <= 2) {
        return Promise.reject(new TypeError('error loading dynamically imported module'))
      }
      return { registerApiGlobally }
    })

    const { setupCommonEnv } = await import('../../../packages/vitest/src/runtime/setup-common.js')
    await expect(setupCommonEnv({ globals: true, defines: {} } as any)).rejects.toThrow()
    await setupCommonEnv({ globals: true, defines: {} } as any)

    expect(attempts).toBe(3)
    expect(registerApiGlobally).toHaveBeenCalledTimes(1)
  })
})
