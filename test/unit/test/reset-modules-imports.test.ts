import { expect, test, vi } from 'vitest'

interface ResetModulesBarrier {
  onEnter: () => void
  release: Promise<void>
}

test('importer waits for a module that stopped importing it after vi.resetModules()', async () => {
  // x imports y, which imports x
  vi.stubEnv('RESET_MODULES_CYCLE', '1')
  await import('./fixtures/reset-modules-cycle/x')
  await import('./fixtures/reset-modules-cycle/y')
  vi.resetModules()
  vi.unstubAllEnvs()

  // x no longer imports y, so y has to wait for x
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  ;(globalThis as { __resetModulesBarrier?: ResetModulesBarrier }).__resetModulesBarrier = {
    onEnter: entered.resolve,
    release: release.promise,
  }

  try {
    const x = import('./fixtures/reset-modules-cycle/x')
    await entered.promise

    let yResolved = false
    const y = import('./fixtures/reset-modules-cycle/y').then((mod) => {
      yResolved = true
      return mod
    })
    // Both modules are already cached, so y reaches its import of x before the next macrotask.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(yResolved).toBe(false)

    release.resolve()
    const { seen } = await y
    await x
    expect(seen).toBe('ready')
  } finally {
    release.resolve()
    delete (globalThis as { __resetModulesBarrier?: ResetModulesBarrier }).__resetModulesBarrier
  }
})
