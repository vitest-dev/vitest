import type { TemporalTimelike } from '@sinonjs/fake-timers'
import type { ModuleMockImportOriginal, TestModuleMocker } from '@vitest/mocker'
import type {
  MaybeMocked,
  MaybeMockedDeep,
  MaybePartiallyMocked,
  MaybePartiallyMockedDeep,
  MockInstance,
} from '@vitest/spy'
import type { RandomAdapter, RandomSource } from '@vitest/utils/random-source'
import type { Disposable } from 'vitest/optional-runtime-types.js'
import type { RuntimeOptions, SerializedConfig } from '../runtime/config'
import type { VitestMocker } from '../runtime/moduleRunner/moduleMocker'
import type { Suite, Test } from '../runtime/runner/types'
import type { MockFactoryWithHelper, MockOptions } from '../types/mocker'
import type { FakeTimersConfig } from './mock/timers'
import {
  clearAllMocks,
  fn,
  isMockFunction,
  resetAllMocks,
  restoreAllMocks,
  spyOn,
} from '@vitest/spy'
import { assertTypes, createSimpleStackTrace } from '@vitest/utils/helpers'
import { addRandomAdapter, createRandomSource } from '@vitest/utils/random-source'
import { getSafeTimers } from '@vitest/utils/timers'
import { hasOwnRandomFakes, isTimeRange } from '../runtime/runner/fakes'
import {
  getCurrentFixtureRandom,
  getGlobalsRandom,
  isRunningParallelHooks,
} from '../runtime/runner/seed'
import { getCurrentContext, tracksCurrentTask } from '../runtime/runner/test-state'
import { getWorkerState, isChildProcess, resetModules } from '../runtime/utils'
import { copyStackTrace } from '../utils/errors'
import { createLabelRandom, getLabelSeed } from '../utils/random'
import { parseSingleStack } from '../utils/source-map'
import { FakeRandom } from './mock/random'
import { FakeTimers } from './mock/timers'
import { isWhenChain, when } from './mock/when'
import { waitFor, waitUntil } from './wait'

type ESModuleExports = Record<string, unknown>

export interface VitestUtils {
  /**
   * Checks if fake timers are enabled.
   */
  isFakeTimers: () => boolean
  /**
   * This method wraps all further calls to timers until [`vi.useRealTimers()`](https://vitest.dev/api/vi#vi-userealtimers) is called.
   */
  useFakeTimers: (config?: FakeTimersConfig) => VitestUtils
  /**
   * Restores mocked timers to their original implementations. All timers that were scheduled before will be discarded.
   */
  useRealTimers: () => VitestUtils
  /**
   * This method will call every timer that was initiated after [`vi.useFakeTimers`](https://vitest.dev/api/vi#vi-usefaketimers) call.
   * It will not fire any timer that was initiated during its call.
   */
  runOnlyPendingTimers: () => VitestUtils
  /**
   * This method will asynchronously call every timer that was initiated after [`vi.useFakeTimers`](https://vitest.dev/api/vi#vi-usefaketimers) call, even asynchronous ones.
   * It will not fire any timer that was initiated during its call.
   */
  runOnlyPendingTimersAsync: () => Promise<VitestUtils>
  /**
   * This method will invoke every initiated timer until the timer queue is empty. It means that every timer called during `runAllTimers` will be fired.
   * If you have an infinite interval, it will throw after 10,000 tries (can be configured with [`fakeTimers.loopLimit`](https://vitest.dev/config/faketimers#faketimers-looplimit)).
   */
  runAllTimers: () => VitestUtils
  /**
   * This method will asynchronously invoke every initiated timer until the timer queue is empty. It means that every timer called during `runAllTimersAsync` will be fired even asynchronous timers.
   * If you have an infinite interval, it will throw after 10 000 tries (can be configured with [`fakeTimers.loopLimit`](https://vitest.dev/config/faketimers#faketimers-looplimit)).
   */
  runAllTimersAsync: () => Promise<VitestUtils>
  /**
   * Calls every microtask that was queued by `process.nextTick`. This will also run all microtasks scheduled by themselves.
   */
  runAllTicks: () => VitestUtils
  /**
   * This method will invoke every initiated timer until the specified number of milliseconds is passed or the queue is empty - whatever comes first.
   */
  advanceTimersByTime: (ms: number) => VitestUtils
  /**
   * This method will invoke every initiated timer until the specified number of milliseconds is passed or the queue is empty - whatever comes first. This will include and await asynchronously set timers.
   */
  advanceTimersByTimeAsync: (ms: number) => Promise<VitestUtils>
  /**
   * Will call next available timer. Useful to make assertions between each timer call. You can chain call it to manage timers by yourself.
   */
  advanceTimersToNextTimer: () => VitestUtils
  /**
   * Will call next available timer and wait until it's resolved if it was set asynchronously. Useful to make assertions between each timer call.
   */
  advanceTimersToNextTimerAsync: () => Promise<VitestUtils>
  /**
   * Similar to [`vi.advanceTimersByTime`](https://vitest.dev/api/vi#vi-advancetimersbytime), but will advance timers by the milliseconds needed to execute callbacks currently scheduled with `requestAnimationFrame`.
   */
  advanceTimersToNextFrame: () => VitestUtils
  /**
   * Get the number of waiting timers.
   */
  getTimerCount: () => number
  /**
   * If fake timers are enabled, this method simulates a user changing the system clock (will affect date related API like `hrtime`, `performance.now` or `new Date()`) - however, it will not fire any timers.
   * If fake timers are not enabled, this method will only mock `Date.*` and `new Date()` calls.
   */
  setSystemTime: (time: number | string | Date | TemporalTimelike) => VitestUtils
  /**
   * Returns mocked current date. If date is not mocked the method will return `null`.
   */
  getMockedSystemTime: () => Date | null
  /**
   * When using `vi.useFakeTimers`, `Date.now` calls are mocked. If you need to get real time in milliseconds, you can call this function.
   */
  getRealSystemTime: () => number
  /**
   * Removes all timers that are scheduled to run. These timers will never run in the future.
   */
  clearAllTimers: () => VitestUtils

  /**
   * Controls how fake timers are advanced.
   * @param mode The mode to use for advancing timers.
   * - `manual`: The default behavior. Timers will only advance when you call one of `vi.advanceTimers...()` methods.
   * - `nextTimerAsync`: Timers will be advanced automatically to the next available timer after each macrotask.
   * - `interval`: Timers are advanced automatically by a specified interval.
   * @param interval The interval in milliseconds to use when `mode` is `'interval'`.
   */
  setTimerTickMode: ((mode: 'manual' | 'nextTimerAsync') => VitestUtils) &
    ((mode: 'interval', interval?: number) => VitestUtils)

  /**
   * Creates a spy on a method or getter/setter of an object similar to [`vi.fn()`](https://vitest.dev/api/vi#vi-fn). It returns a [mock function](https://vitest.dev/api/mock).
   * @example
   * ```ts
   * const cart = {
   *   getApples: () => 42
   * }
   *
   * const spy = vi.spyOn(cart, 'getApples').mockReturnValue(10)
   *
   * expect(cart.getApples()).toBe(10)
   * expect(spy).toHaveBeenCalled()
   * expect(spy).toHaveReturnedWith(10)
   * ```
   */
  spyOn: typeof spyOn

  /**
   * Creates a spy on a function, though can be initiated without one. Every time a function is invoked, it stores its call arguments, returns, and instances. Also, you can manipulate its behavior with [methods](https://vitest.dev/api/mock).
   *
   * If no function is given, mock will return `undefined`, when invoked.
   * @example
   * ```ts
   * const getApples = vi.fn(() => 0)
   *
   * getApples()
   *
   * expect(getApples).toHaveBeenCalled()
   * expect(getApples).toHaveReturnedWith(0)
   *
   * getApples.mockReturnValueOnce(5)
   *
   * expect(getApples()).toBe(5)
   * expect(getApples).toHaveNthReturnedWith(2, 5)
   * ```
   */
  fn: typeof fn

  when: typeof when
  isWhenChain: typeof isWhenChain

  /**
   * Wait for the callback to execute successfully. If the callback throws an error or returns a rejected promise it will continue to wait until it succeeds or times out.
   *
   * This is very useful when you need to wait for some asynchronous action to complete, for example, when you start a server and need to wait for it to start.
   * @example
   * ```ts
   * const server = createServer()
   *
   * await vi.waitFor(
   *   () => {
   *     if (!server.isReady)
   *       throw new Error('Server not started')
   *
   *     console.log('Server started')
   *   }, {
   *     timeout: 500, // default is 1000
   *     interval: 20, // default is 50
   *   }
   * )
   * ```
   */
  waitFor: typeof waitFor

  /**
   * Wraps a function to create an assertion helper. When an assertion fails inside the helper,
   * the error stack trace will point to where the helper was called, not inside the helper itself.
   * Works with both synchronous and asynchronous functions, and supports `expect.soft()`.
   *
   * @example
   * ```ts
   * const myEqual = vi.defineHelper((x, y) => {
   *   expect(x).toEqual(y)
   * })
   *
   * test('example', () => {
   *   myEqual('left', 'right') // Error points to this line
   * })
   * ```
   * Example output:
   * ```
   * FAIL  example.test.ts > example
   * AssertionError: expected 'left' to deeply equal 'right'
   *
   * Expected: "right"
   * Received: "left"
   *
   *  ❯ example.test.ts:6:3
   *       4| test('example', () => {
   *       5|   myEqual('left', 'right')
   *        |   ^
   *       6| })
   * ```
   * @param fn The assertion function to wrap
   * @returns A wrapped function with the same signature
   */
  defineHelper: <F extends (...args: any) => any>(fn: F) => F

  /**
   * This is similar to [`vi.waitFor`](https://vitest.dev/api/vi#vi-waitfor), but if the callback throws any errors, execution is immediately interrupted and an error message is received.
   *
   * If the callback returns a falsy value, the next check will continue until a truthy value is returned. This is useful when you need to wait for something to exist before taking the next step.
   * @example
   * ```ts
   * const element = await vi.waitUntil(
   *   () => document.querySelector('.element'),
   *   {
   *     timeout: 500, // default is 1000
   *     interval: 20, // default is 50
   *   }
   * )
   *
   * // do something with the element
   * expect(element.querySelector('.element-child')).toBeTruthy()
   * ```
   */
  waitUntil: typeof waitUntil

  /**
   * Run the factory before imports are evaluated. You can return a value from the factory
   * to reuse it inside your [`vi.mock`](https://vitest.dev/api/vi#vi-mock) factory and tests.
   *
   * If used with [`vi.mock`](https://vitest.dev/api/vi#vi-mock), both will be hoisted in the order they are defined in.
   */
  hoisted: <T>(factory: () => T) => T

  /**
   * Mocks every import call to the module even if it was already statically imported.
   *
   * The call to `vi.mock` is hoisted to the top of the file, so you don't have access to variables declared in the global file scope
   * unless they are defined with [`vi.hoisted`](https://vitest.dev/api/vi#vi-hoisted) before this call.
   *
   * Mocking algorithm is described in [documentation](https://vitest.dev/guide/mocking/modules).
   * @param path Path to the module. Can be aliased, if your Vitest config supports it
   * @param factory Mocked module factory. The result of this function will be an exports object
   */
  // oxlint-disable-next-line typescript/method-signature-style
  mock(path: string, factory?: MockFactoryWithHelper | MockOptions): void
  // oxlint-disable-next-line typescript/method-signature-style
  mock<T>(module: Promise<T>, factory?: MockFactoryWithHelper<T> | MockOptions): void

  /**
   * Removes module from mocked registry. All calls to import will return the original module even if it was mocked before.
   *
   * This call is hoisted to the top of the file, so it will only unmock modules that were defined in `setupFiles`, for example.
   * @param path Path to the module. Can be aliased, if your Vitest config supports it
   */
  // oxlint-disable-next-line typescript/method-signature-style
  unmock(path: string): void
  // oxlint-disable-next-line typescript/method-signature-style
  unmock(module: Promise<unknown>): void

  /**
   * Mocks every subsequent [dynamic import](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/import) call.
   *
   * Unlike [`vi.mock`](https://vitest.dev/api/vi#vi-mock), this method will not mock statically imported modules because it is not hoisted to the top of the file.
   *
   * Mocking algorithm is described in [documentation](https://vitest.dev/guide/mocking/modules).
   * @param path Path to the module. Can be aliased, if your Vitest config supports it
   * @param factory Mocked module factory. The result of this function will be an exports object
   *
   * @returns A disposable object that calls {@link doUnmock()} when disposed
   */
  // oxlint-disable-next-line typescript/method-signature-style
  doMock(path: string, factory?: MockFactoryWithHelper | MockOptions): Disposable
  // oxlint-disable-next-line typescript/method-signature-style
  doMock<T>(module: Promise<T>, factory?: MockFactoryWithHelper<T> | MockOptions): Disposable
  /**
   * Removes module from mocked registry. All subsequent calls to import will return original module.
   *
   * Unlike [`vi.unmock`](https://vitest.dev/api/vi#vi-unmock), this method is not hoisted to the top of the file.
   * @param path Path to the module. Can be aliased, if your Vitest config supports it
   */
  // oxlint-disable-next-line typescript/method-signature-style
  doUnmock(path: string): void
  // oxlint-disable-next-line typescript/method-signature-style
  doUnmock(module: Promise<unknown>): void

  /**
   * Imports module, bypassing all checks if it should be mocked.
   * Can be useful if you want to mock module partially.
   * @example
   * ```ts
   * vi.mock('./example.js', async () => {
   *  const original = await vi.importActual<typeof import('./example.js')>('./example.js')
   *
   *  return { ...original, get: vi.fn() }
   * })
   * ```
   * @param path Path to the module. Can be aliased, if your config supports it
   */
  importActual: <T = ESModuleExports>(path: string) => Promise<T>

  /**
   * Imports a module with all of its properties and nested properties mocked.
   *
   * Mocking algorithm is described in [documentation](https://vitest.dev/guide/mocking/modules).
   * @example
   * ```ts
   * const example = await vi.importMock<typeof import('./example.js')>('./example.js')
   * example.calc.mockReturnValue(10)
   * expect(example.calc()).toBe(10)
   * ```
   * @param path Path to the module. Can be aliased, if your config supports it
   * @returns Fully mocked module
   */
  importMock: <T = ESModuleExports>(path: string) => Promise<MaybeMockedDeep<T>>

  /**
   * Returns the original module synchronously, bypassing all checks if it should be mocked.
   * Requires `experimental.syncModuleRunner`.
   * The module must be loaded already, for example, imported or mocked by the test file.
   * @example
   * ```ts
   * vi.mock('./example.js', () => {
   *  const original = vi.requireActual<typeof import('./example.js')>('./example.js')
   *
   *  return { ...original, get: vi.fn() }
   * })
   * ```
   * @param path Path to the module. Can be aliased, if your config supports it
   */
  requireActual: <T = ESModuleExports>(path: string) => T

  /**
   * Returns a module with all of its properties and nested properties mocked synchronously.
   * Requires `experimental.syncModuleRunner`.
   * The module must be loaded already, for example, imported or mocked by the test file.
   * @param path Path to the module. Can be aliased, if your config supports it
   * @returns Fully mocked module
   */
  requireMock: <T = ESModuleExports>(path: string) => MaybeMockedDeep<T>

  /**
   * Deeply mocks properties and methods of a given object
   * in the same way as `vi.mock()` mocks module exports.
   *
   * @example
   * ```ts
   * const original = {
   *   simple: () => 'value',
   *   nested: {
   *     method: () => 'real'
   *   },
   *   prop: 'foo',
   * }
   *
   * const mocked = vi.mockObject(original)
   * expect(mocked.simple()).toBe(undefined)
   * expect(mocked.nested.method()).toBe(undefined)
   * expect(mocked.prop).toBe('foo')
   *
   * mocked.simple.mockReturnValue('mocked')
   * mocked.nested.method.mockReturnValue('mocked nested')
   *
   * expect(mocked.simple()).toBe('mocked')
   * expect(mocked.nested.method()).toBe('mocked nested')
   *
   * const spied = vi.mockObject(original, { spy: true })
   * expect(spied.simple()).toBe('value')
   * expect(spied.simple).toHaveBeenCalled()
   * expect(spied.simple.mock.results[0]).toEqual({ type: 'return', value: 'value' })
   * ```
   *
   * @param value - The object to be mocked
   * @returns A deeply mocked version of the input object
   */
  mockObject: <T>(value: T, options?: MockOptions) => MaybeMockedDeep<T>

  /**
   * Type helper for TypeScript. Just returns the object that was passed.
   *
   * When `partial` is `true` it will expect a `Partial<T>` as a return value. By default, this will only make TypeScript believe that
   * the first level values are mocked. You can pass down `{ partial: true, deep: true }` to make nested objects also partial recursively.
   * @example
   * ```ts
   * import example from './example.js'
   * vi.mock('./example.js')
   *
   * test('1 + 1 equals 10' async () => {
   *  vi.mocked(example.calc).mockReturnValue(10)
   *  expect(example.calc(1, '+', 1)).toBe(10)
   * })
   * ```
   * @param item Anything that can be mocked
   * @param deep If the object is deeply mocked
   * @param options If the object is partially or deeply mocked
   */
  mocked: (<T>(item: T, deep?: false) => MaybeMocked<T>) &
    (<T>(item: T, deep: true) => MaybeMockedDeep<T>) &
    (<T>(item: T, options: { partial?: false; deep?: false }) => MaybeMocked<T>) &
    (<T>(item: T, options: { partial?: false; deep: true }) => MaybeMockedDeep<T>) &
    (<T>(item: T, options: { partial: true; deep?: false }) => MaybePartiallyMocked<T>) &
    (<T>(item: T, options: { partial: true; deep: true }) => MaybePartiallyMockedDeep<T>) &
    (<T>(item: T) => MaybeMocked<T>)

  /**
   * Checks that a given parameter is a mock function. If you are using TypeScript, it will also narrow down its type.
   */
  isMockFunction: (fn: any) => fn is MockInstance

  /**
   * Calls [`.mockClear()`](https://vitest.dev/api/mock#mockclear) on every mocked function.
   *
   * This will only empty `.mock` state, it will not affect mock implementations.
   *
   * This is useful if you need to clean up mocks between different assertions within a test.
   */
  clearAllMocks: () => VitestUtils

  /**
   * Calls [`.mockReset()`](https://vitest.dev/api/mock#mockreset) on every mocked function.
   *
   * This will empty `.mock` state, reset "once" implementations, and reset each mock's base implementation to its original.
   *
   * This is useful when you want to reset all mocks to their original states.
   */
  resetAllMocks: () => VitestUtils

  /**
   * Calls [`.mockRestore()`](https://vitest.dev/api/mock#mockrestore) on every mocked function.
   *
   * This will empty `.mock` state, restore all original mock implementations, and restore original descriptors of spied-on objects.
   *
   * This is useful for inter-test cleanup and/or removing mocks created by [`vi.spyOn(...)`](https://vitest.dev/api/vi#vi-spyon).
   */
  restoreAllMocks: () => VitestUtils

  /**
   * Makes value available on global namespace.
   * Useful, if you want to have global variables available, like `IntersectionObserver`.
   * You can return it back to original value with `vi.unstubAllGlobals`, or by enabling `unstubGlobals` config option.
   */
  stubGlobal: (name: string | symbol | number, value: unknown) => VitestUtils

  /**
   * Changes the value of `import.meta.env` and `process.env`.
   * You can return it back to original value with `vi.unstubAllEnvs`, or by enabling `unstubEnvs` config option.
   */
  stubEnv: <T extends string>(
    name: T,
    value: T extends 'PROD' | 'DEV' | 'SSR' ? boolean | undefined : string | undefined,
  ) => VitestUtils

  /**
   * Reset the value to original value that was available before first `vi.stubGlobal` was called.
   */
  unstubAllGlobals: () => VitestUtils

  /**
   * Reset environmental variables to the ones that were available before first `vi.stubEnv` was called.
   */
  unstubAllEnvs: () => VitestUtils

  /**
   * Resets modules registry by clearing the cache of all modules. This allows modules to be reevaluated when reimported.
   * Top-level imports cannot be re-evaluated. Might be useful to isolate modules where local state conflicts between tests.
   *
   * This method does not reset mocks registry. To clear mocks registry, use [`vi.unmock`](https://vitest.dev/api/vi#vi-unmock) or [`vi.doUnmock`](https://vitest.dev/api/vi#vi-dounmock).
   */
  resetModules: () => VitestUtils

  /**
   * Wait for all imports to load. Useful, if you have a synchronous call that starts
   * importing a module that you cannot await otherwise.
   * Will also wait for new imports, started during the wait.
   */
  dynamicImportSettled: () => Promise<void>

  /**
   * Updates runtime config. You can only change values that are used when executing tests.
   */
  setConfig: (config: RuntimeOptions) => void

  /**
   * If config was changed with `vi.setConfig`, this will reset it to the original state().
   */
  resetConfig: () => void

  /**
   * Returns a random source for code without a test context, such as `beforeAll`, fixtures and module scope.
   * The values depend only on the `seed` option, the project name and the labels,
   * so equal labels return equal values in every file of the project.
   * @see {@link https://vitest.dev/api/vi#vi-createrandom}
   */
  createRandom: (label: string, ...labels: string[]) => RandomSource

  /**
   * Registers an adapter, so that `random.draw()` can make values with the generators of another
   * library. If more than one adapter accepts a generator, the last registered adapter makes the value.
   * An adapter replaces an earlier adapter with the same label.
   * @experimental
   * @see {@link https://vitest.dev/api/vi#vi-addrandomadapter}
   */
  addRandomAdapter: <S, C = undefined>(adapter: RandomAdapter<S, C>) => void

  /**
   * Replaces `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID` and the random functions of `node:crypto`
   * with functions that return values from the `seed` option, until [`vi.useRealRandom()`](https://vitest.dev/api/vi#vi-userealrandom) is called.
   * Each test gets its own values, so its values do not depend on other tests.
   * In a concurrent test, the call changes the functions only for that test. On Node.js 22 and in browser mode,
   * the functions throw an error in concurrent tests.
   * @see {@link https://vitest.dev/api/vi#vi-usefakerandom}
   */
  useFakeRandom: () => VitestUtils
  /**
   * Restores the functions that [`vi.useFakeRandom()`](https://vitest.dev/api/vi#vi-usefakerandom) replaced.
   */
  useRealRandom: () => VitestUtils
  /**
   * Checks if [`vi.useFakeRandom()`](https://vitest.dev/api/vi#vi-usefakerandom) replaced the random functions.
   */
  isFakeRandom: () => boolean
}

let _random: FakeRandom | undefined
let _workerRandom: RandomSource | undefined
let _loadingFileId: string | undefined
// `vi.useFakeRandom()` outside of the concurrent tasks that have their own fakes
let globalFakeRandom = false
const taskFakeRandom = new Map<Test | Suite, boolean>()

function createVitest(): VitestUtils {
  let _config: null | SerializedConfig = null

  const state = () => getWorkerState()

  let _timers: FakeTimers

  const timers = () =>
    (_timers ||= new FakeTimers({
      global: globalThis,
      config: state().config.fakeTimers,
    }))

  const _stubsGlobal = new Map<string | symbol | number, PropertyDescriptor | undefined>()
  const _stubsEnv = new Map()

  const _envBooleans = ['PROD', 'DEV', 'SSR']

  const utils: VitestUtils = {
    useFakeTimers(config?: FakeTimersConfig) {
      if (isChildProcess()) {
        if (
          config?.toFake?.includes('nextTick') ||
          state().config?.fakeTimers?.toFake?.includes('nextTick')
        ) {
          throw new Error(
            'vi.useFakeTimers({ toFake: ["nextTick"] }) is not supported in node:child_process. Use --pool=threads if mocking nextTick is required.',
          )
        }
      }

      const fakeTimers = config
        ? { ...state().config.fakeTimers, ...config }
        : state().config.fakeTimers
      if (isTimeRange(fakeTimers?.now)) {
        throw new TypeError(
          'A `now` range takes the time from the seed of a test, so it works only in the `fakeTimers` option of a test: `test(name, { fakeTimers: { now: { min, max } } }, fn)`.',
        )
      }
      timers().configure(fakeTimers)

      timers().useFakeTimers()
      return utils
    },

    isFakeTimers() {
      return timers().isFakeTimers()
    },

    useRealTimers() {
      timers().useRealTimers()
      return utils
    },

    runOnlyPendingTimers() {
      timers().runOnlyPendingTimers()
      return utils
    },

    async runOnlyPendingTimersAsync() {
      await timers().runOnlyPendingTimersAsync()
      return utils
    },

    runAllTimers() {
      timers().runAllTimers()
      return utils
    },

    async runAllTimersAsync() {
      await timers().runAllTimersAsync()
      return utils
    },

    runAllTicks() {
      timers().runAllTicks()
      return utils
    },

    advanceTimersByTime(ms: number) {
      timers().advanceTimersByTime(ms)
      return utils
    },

    async advanceTimersByTimeAsync(ms: number) {
      await timers().advanceTimersByTimeAsync(ms)
      return utils
    },

    advanceTimersToNextTimer() {
      timers().advanceTimersToNextTimer()
      return utils
    },

    async advanceTimersToNextTimerAsync() {
      await timers().advanceTimersToNextTimerAsync()
      return utils
    },

    advanceTimersToNextFrame() {
      timers().advanceTimersToNextFrame()
      return utils
    },

    getTimerCount() {
      return timers().getTimerCount()
    },

    setSystemTime(time: number | string | Date | TemporalTimelike) {
      timers().setSystemTime(time)
      return utils
    },

    getMockedSystemTime() {
      return timers().getMockedSystemTime()
    },

    getRealSystemTime() {
      return timers().getRealSystemTime()
    },

    clearAllTimers() {
      timers().clearAllTimers()
      return utils
    },

    setTimerTickMode(mode: 'manual' | 'nextTimerAsync' | 'interval', interval?: number) {
      timers().setTimerTickMode(mode, interval)
      return utils
    },

    // mocks

    spyOn: ((object: any, ...args: [any, any?]) => {
      if (object?.[Symbol.toStringTag] === 'Module') {
        assertMockingSupported('vi.spyOn() on a module namespace')
      }
      return spyOn(getSpyTarget(object), ...args)
    }) as typeof spyOn,
    fn,
    when,
    isWhenChain,
    waitFor,
    waitUntil,
    defineHelper: (fn) => {
      return function __VITEST_HELPER__(this: any, ...args: any[]): any {
        const result = fn.apply(this, args)
        if (result && typeof result === 'object' && typeof result.then === 'function') {
          const stackTraceError = new Error('STACK_TRACE_ERROR')
          return (async function __VITEST_HELPER__() {
            try {
              return await result
            } catch (error) {
              if (error instanceof Error && !error.stack?.includes('__VITEST_HELPER__')) {
                copyStackTrace(error, stackTraceError)
              }
              throw error
            }
          })()
        }
        return result
      } as any
    },
    hoisted<T>(factory: () => T): T {
      assertTypes(factory, '"vi.hoisted" factory', ['function'])
      return factory()
    },

    mock(path: string | Promise<unknown>, factory?: MockOptions | MockFactoryWithHelper) {
      if (typeof path !== 'string') {
        throw new TypeError(`vi.mock() expects a string path, but received a ${typeof path}`)
      }
      assertMockingSupported('vi.mock()')
      const importer = getImporter()
      _mocker().queueMock(
        path,
        importer,
        typeof factory === 'function'
          ? () => factory(createImportOriginal(path, importer))
          : factory,
      )
    },

    unmock(path: string | Promise<unknown>) {
      if (typeof path !== 'string') {
        throw new TypeError(`vi.unmock() expects a string path, but received a ${typeof path}`)
      }
      _mocker().queueUnmock(path, getImporter())
    },

    doMock(path: string | Promise<unknown>, factory?: MockOptions | MockFactoryWithHelper) {
      if (typeof path !== 'string') {
        throw new TypeError(`vi.doMock() expects a string path, but received a ${typeof path}`)
      }
      assertMockingSupported('vi.doMock()')
      const importer = getImporter()
      _mocker().queueMock(
        path,
        importer,
        typeof factory === 'function'
          ? () => factory(createImportOriginal(path, importer))
          : factory,
      )

      const rv = {} as Disposable
      if (Symbol.dispose) {
        rv[Symbol.dispose] = () => {
          _mocker().queueUnmock(path, importer)
        }
      }
      return rv
    },

    doUnmock(path: string | Promise<unknown>) {
      if (typeof path !== 'string') {
        throw new TypeError(`vi.doUnmock() expects a string path, but received a ${typeof path}`)
      }
      const importer = getImporter()
      _mocker().queueUnmock(path, importer)
    },

    async importActual<T = unknown>(path: string): Promise<T> {
      assertMockingSupported('vi.importActual()')
      const importer = getImporter()
      return _mocker().importActual<T>(path, importer, _mocker().getMockContext().callstack)
    },

    async importMock<T>(path: string): Promise<MaybeMockedDeep<T>> {
      assertMockingSupported('vi.importMock()')
      const importer = getImporter()
      return _mocker().importMock(path, importer)
    },

    requireActual<T = unknown>(path: string): T {
      return requireOriginal<T>('vi.requireActual', path, getImporter())
    },

    requireMock<T>(path: string): MaybeMockedDeep<T> {
      const mocker: TestModuleMocker = _mocker()
      if (!mocker.requireMock) {
        throw createSyncImportError('vi.requireMock')
      }
      return mocker.requireMock(path, getImporter())
    },

    mockObject<T>(value: T, options?: MockOptions) {
      return _mocker().mockObject({ value }, undefined, options?.spy ? 'autospy' : 'automock').value
    },

    // this is typed in the interface so it's not necessary to type it here
    mocked<T>(item: T, _options = {}): any {
      return item
    },

    isMockFunction(fn: any): fn is MockInstance {
      return isMockFunction(fn)
    },

    clearAllMocks() {
      clearAllMocks()
      return utils
    },

    resetAllMocks() {
      resetAllMocks()
      return utils
    },

    restoreAllMocks() {
      restoreAllMocks()
      return utils
    },

    stubGlobal(name: string | symbol | number, value: any) {
      if (!_stubsGlobal.has(name)) {
        _stubsGlobal.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
      }
      Object.defineProperty(globalThis, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
      })
      return utils
    },

    stubEnv(name: string, value: string | boolean | undefined) {
      const env = state().metaEnv
      if (!_stubsEnv.has(name)) {
        _stubsEnv.set(name, env[name])
      }
      if (value === undefined) {
        delete env[name]
      } else if (_envBooleans.includes(name)) {
        env[name] = value ? '1' : ''
      } else {
        env[name] = String(value)
      }
      return utils
    },

    unstubAllGlobals() {
      _stubsGlobal.forEach((original, name) => {
        if (!original) {
          Reflect.deleteProperty(globalThis, name)
        } else {
          Object.defineProperty(globalThis, name, original)
        }
      })
      _stubsGlobal.clear()
      return utils
    },

    unstubAllEnvs() {
      const env = state().metaEnv
      _stubsEnv.forEach((original, name) => {
        if (original === undefined) {
          delete env[name]
        } else {
          env[name] = original
        }
      })
      _stubsEnv.clear()
      return utils
    },

    resetModules() {
      assertMockingSupported('vi.resetModules()')
      resetModules(state().evaluatedModules)
      return utils
    },

    async dynamicImportSettled() {
      return waitForImportsToResolve()
    },

    setConfig(config: RuntimeOptions) {
      if (!_config) {
        _config = { ...state().config }
      }
      Object.assign(state().config, config)
    },

    resetConfig() {
      if (_config) {
        Object.assign(state().config, _config)
      }
    },

    createRandom(label: string, ...labels: string[]) {
      const config = state().config
      return createLabelRandom(config.seed, config.name ?? '', [label, ...labels])
    },

    addRandomAdapter,

    useFakeRandom() {
      const task = getOwnRandomTask()
      if (task) {
        setTaskFakeRandom(task, true)
      } else {
        globalFakeRandom = false
        random().useFakeRandom()
        globalFakeRandom = true
      }
      return utils
    },

    useRealRandom() {
      const task = getOwnRandomTask()
      if (task) {
        setTaskFakeRandom(task, false)
      } else {
        globalFakeRandom = false
        removeUnusedFakeRandom()
      }
      return utils
    },

    isFakeRandom() {
      const context = getCurrentContext()
      return context ? isFakeRandomIn(context.task) : globalFakeRandom
    },
  }

  return utils
}

function random(): FakeRandom {
  return (_random ??= new FakeRandom(globalThis, getFakeRandomSource))
}

function getFakeRandomSource(): RandomSource | undefined {
  const { current, config } = getWorkerState()
  if (current?.concurrent && !tracksCurrentTask()) {
    throw new Error(
      'The fake random functions cannot be used in concurrent tests and suites on Node.js 22 and in browser mode, because their values would depend on the order of the calls. Use `context.random` or `vi.createRandom()` instead.',
    )
  }
  if (isRunningParallelHooks()) {
    throw new Error(
      "The fake random functions cannot be used in hooks that run at the same time (`sequence.hooks: 'parallel'`), because their values would depend on the order of the calls. Use `context.random` or `vi.createRandom()` instead.",
    )
  }
  const context = getCurrentContext()
  if (context) {
    if (!isFakeRandomIn(context.task)) {
      return undefined
    }
    return (
      getGlobalsRandom(context.task, config.seed, context.fixtureRandom) ?? getWorkerRandom(config)
    )
  }
  // a file that is not collected yet loads its modules, and their values do not depend on it
  const loading = current?.type === 'suite' && current.mode === 'queued'
  // each file starts the values again, as in a new worker, also with `isolate: false`
  if (loading && current.id !== _loadingFileId) {
    _loadingFileId = current.id
    _workerRandom = undefined
  }
  return (
    (loading ? undefined : getGlobalsRandom(current, config.seed, getCurrentFixtureRandom())) ??
    getWorkerRandom(config)
  )
}

// the modules that load, and code that runs outside of a file, for example after the last file
function getWorkerRandom(config: SerializedConfig): RandomSource {
  return (_workerRandom ??= createRandomSource(
    getLabelSeed(config.seed, config.name ?? '', ['vitest:globals']),
  ))
}

function getOwnRandomTask(): Test | Suite | undefined {
  const task = getCurrentContext()?.task
  return task && hasOwnRandomFakes(task) ? task : undefined
}

function isFakeRandomIn(task: Test | Suite | undefined): boolean {
  for (let current = task; current; current = current.suite) {
    const fake = taskFakeRandom.get(current)
    if (fake !== undefined) {
      return fake
    }
  }
  return globalFakeRandom
}

// the fakes of a concurrent test or suite, and of the tasks in it, until the task ends
export function setTaskFakeRandom(task: Test | Suite, fake: boolean | undefined): void {
  if (fake && !random().isFakeRandom()) {
    random().useFakeRandom()
  }
  if (fake === undefined) {
    taskFakeRandom.delete(task)
  } else {
    taskFakeRandom.set(task, fake)
  }
  removeUnusedFakeRandom()
}

function removeUnusedFakeRandom(): void {
  if (
    !globalFakeRandom &&
    _random?.isFakeRandom() &&
    !Array.from(taskFakeRandom.values()).includes(true)
  ) {
    _random.useRealRandom()
  }
}

export const vitest: VitestUtils = createVitest()
export const vi: VitestUtils = vitest

function assertMockingSupported(api: string) {
  const { config, environment } = getWorkerState()
  const viteEnvironment = environment.viteEnvironment || environment.name
  if (config.bundledEnvironments?.includes(viteEnvironment)) {
    throw new Error(
      `${api} is not supported because the "${viteEnvironment}" environment is bundled. ` +
        `Module mocking doesn't work with Vite's full bundle mode.`,
    )
  }
}

function _mocker(): VitestMocker {
  // @ts-expect-error injected by vite-nide
  return typeof __vitest_mocker__ !== 'undefined'
    ? // @ts-expect-error injected by vite-nide
      __vitest_mocker__
    : new Proxy({} as any, {
        get(_, name) {
          throw new Error(
            'Vitest mocker was not initialized in this environment. ' +
              `vi.${String(name)}() is forbidden.`,
          )
        },
      })
}

// the namespaces of `experimental.syncModuleRunner` cannot be changed, the mocker has the object behind them
function getSpyTarget(object: any): any {
  const tag = object?.[Symbol.toStringTag]
  if (tag !== 'Module' && tag !== 'Deferred Module') {
    return object
  }
  const mocker: unknown = Reflect.get(globalThis, '__vitest_mocker__')
  return typeof mocker === 'object' &&
    mocker !== null &&
    'getSpyTarget' in mocker &&
    typeof mocker.getSpyTarget === 'function'
    ? mocker.getSpyTarget(object)
    : object
}

function createImportOriginal(path: string, importer: string): ModuleMockImportOriginal {
  return Object.assign(
    <T>() => _mocker().importActual<T>(path, importer, _mocker().getMockContext().callstack),
    { sync: <T>() => requireOriginal<T>('importOriginal.sync', path, importer) },
  )
}

function requireOriginal<T>(api: string, path: string, importer: string): T {
  const mocker: TestModuleMocker = _mocker()
  if (!mocker.requireActual) {
    throw createSyncImportError(api)
  }
  return mocker.requireActual<T>(path, importer)
}

function createSyncImportError(api: string) {
  return new Error(`[vitest] "${api}" is supported only with "experimental.syncModuleRunner".`)
}

function getImporter() {
  const stackTrace = createSimpleStackTrace({ stackTraceLimit: 5 })
  const stackArray = stackTrace.split('\n')
  const currentIndex = stackArray.findIndex((stack) => stack.includes('getImporter'))
  const [currentStack, ...callerStacks] = stackArray.slice(currentIndex)
  const currentFile = parseSingleStack(currentStack)?.file
  // Safari 26.0 repeats the frame of an async method, so there can be several frames from this file
  for (const stack of callerStacks) {
    const file = parseSingleStack(stack)?.file
    if (file !== currentFile) {
      return file || ''
    }
  }
  return ''
}

function waitNextTick() {
  const { setTimeout } = getSafeTimers()
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function waitForImportsToResolve(): Promise<void> {
  await waitNextTick()
  const state = getWorkerState()
  const promises: Promise<unknown>[] = []
  const resolvingCount = state.resolvingModules.size
  for (const [_, mod] of state.evaluatedModules.idToModuleMap) {
    if (mod.promise && !mod.evaluated) {
      promises.push(mod.promise)
    }
  }
  if (!promises.length && !resolvingCount) {
    return
  }
  await Promise.allSettled(promises)
  await waitForImportsToResolve()
}
