import type { Mock } from 'vitest'
import v8 from 'node:v8'
import vm from 'node:vm'
import { expect, test, vi } from 'vitest'

// flags are shared by the worker threads of a process, so the flag stays on
v8.setFlagsFromString('--expose-gc')
const gc: {
  (): void
  (options: { type: 'minor' | 'major'; execution: 'async' }): Promise<void>
} = vm.runInNewContext('gc')

const v8Major = Number(process.versions.v8.split('.')[0])

type Fn = Mock<() => unknown>

function createMocks(create: () => Fn, use: (mock: Fn) => void): WeakRef<object>[] {
  return Array.from({ length: 100 }, () => {
    const mock = create()
    use(mock)
    return new WeakRef(mock)
  })
}

async function countAlive(refs: WeakRef<object>[]): Promise<number> {
  let alive = refs.length
  for (let attempt = 0; attempt < 10 && alive > 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    gc()
    alive = refs.filter((ref) => ref.deref()).length
  }
  return alive
}

async function promoteToOldSpace(): Promise<void> {
  await gc({ type: 'minor', execution: 'async' })
  await gc({ type: 'minor', execution: 'async' })
}

async function countAliveAfterMinorGc(refs: WeakRef<object>[]): Promise<number> {
  let alive = refs.length
  for (let attempt = 0; attempt < 10 && alive > 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    await gc({ type: 'minor', execution: 'async' })
    alive = refs.filter((ref) => ref.deref()).length
  }
  return alive
}

function noop() {}

test.each([
  ['called, nothing clears them', () => vi.fn(), (mock: Fn) => mock(), noop],
  ['configured, nothing clears them', () => vi.fn(), (mock: Fn) => mock.mockReturnValue(1), noop],
  [
    'created with an implementation, only vi.clearAllMocks() runs',
    () => vi.fn(() => 1),
    noop,
    () => vi.clearAllMocks(),
  ],
  [
    'configured, only vi.clearAllMocks() runs',
    () => vi.fn(),
    (mock: Fn) => mock.mockReturnValue(1),
    () => vi.clearAllMocks(),
  ],
  [
    'called and configured, only vi.clearAllMocks() runs',
    () => vi.fn(),
    (mock: Fn) => {
      mock.mockReturnValue(1)
      mock()
    },
    () => vi.clearAllMocks(),
  ],
])('unreferenced mocks are collected: %s', async (_, create, use, cleanup) => {
  const refs = createMocks(create, use)
  cleanup()

  expect(await countAlive(refs)).toBe(0)
})

test('consuming mockReturnValueOnce and mockImplementationOnce releases values after mockClear() without mockReset()', async () => {
  const mock = vi.fn<(...args: any[]) => any>(() => 'default')
  gc()

  const refs: WeakRef<object>[] = []
  ;(() => {
    const returnVal = { kind: 'once-return' }
    const implVal = { kind: 'once-function-impl' }
    mock.mockReturnValueOnce(returnVal)
    // use `function` (not `=>`) to verify `mock.prototype` unlinks `fn.prototype` after the call
    // oxlint-disable-next-line prefer-arrow-callback
    mock.mockImplementationOnce(function () {
      return implVal
    })
    expect(mock()).toBe(returnVal)
    expect(mock()).toBe(implVal)
    refs.push(new WeakRef(returnVal), new WeakRef(implVal))
  })()

  mock.mockClear()

  expect(await countAlive(refs)).toBe(0)
  expect(mock()).toBe('default')
})

// V8 < 14 (Node <= 24) does not clear WeakRefs during minor GC
test.runIf(v8Major >= 14)('mockClear() and mockReset() release values on V8 minor GC', async () => {
  class Box {
    payload: object
    constructor(payload: object) {
      this.payload = payload
    }
  }
  const syncMock = vi.fn(function (this: unknown, arg: object) {
    return { arg, ctx: this }
  })
  const asyncMock = vi.fn(async (arg: object) => ({ resolved: arg }))
  const CtorMock = vi.fn(Box)
  const onceMock = vi.fn<(...args: any[]) => any>(() => 'default')

  // Promote >= 60 state entries so V8 backing stores live in Old Space at non-trivial capacity
  for (let i = 0; i < 64; i++) {
    syncMock({})
  }
  await asyncMock({})
  expect(new CtorMock({})).toBeInstanceOf(Box)
  onceMock.mockImplementationOnce(() => 'warm-once')
  await promoteToOldSpace()

  const refs: WeakRef<object>[] = []

  await (async () => {
    for (let i = 0; i < 10; i++) {
      const arg = { phase: 1, i }
      const ret = syncMock.call({ context: i }, arg)
      refs.push(new WeakRef(arg), new WeakRef(ret))
    }
    const arg = { phase: 1 }
    const settled = await asyncMock(arg)
    const instance = new CtorMock(arg)
    const onceCaptured = { kind: 'once' }
    const onceFn = () => onceCaptured
    onceMock.mockImplementationOnce(onceFn)
    const returnOnceVal = { arg: {}, ctx: 'return-once' }
    syncMock.mockReturnValueOnce(returnOnceVal)
    expect(syncMock({})).toBe(returnOnceVal)

    refs.push(
      new WeakRef(arg),
      new WeakRef(settled),
      new WeakRef(instance),
      new WeakRef(onceCaptured),
      new WeakRef(onceFn),
      new WeakRef(returnOnceVal),
    )
  })()
  syncMock.mockClear()
  asyncMock.mockClear()
  CtorMock.mockClear()
  onceMock.mockReset()

  expect(await countAliveAfterMinorGc(refs)).toBe(0)
  expect(syncMock.mock.calls).toHaveLength(0)
  expect(asyncMock.mock.calls).toHaveLength(0)
  expect(CtorMock.mock.calls).toHaveLength(0)
  expect(onceMock()).toBe('default')
})
