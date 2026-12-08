interface ResetModulesBarrier {
  onEnter: () => void
  release: Promise<void>
}

const barrier = (globalThis as { __resetModulesBarrier?: ResetModulesBarrier }).__resetModulesBarrier

if (process.env.RESET_MODULES_CYCLE) {
  await import('./y')
}
else if (barrier) {
  barrier.onEnter()
  await barrier.release
}

export const value = 'ready'
