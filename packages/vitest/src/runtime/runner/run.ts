import type { Awaitable, TestError } from '@vitest/utils'
import type { DiffOptions } from '@vitest/utils/diff'
import type { RandomSource } from '@vitest/utils/random-source'
import type { ConcurrencyLimiter } from '../../utils/limit-concurrency'
import type { RandomCallLog } from './divergence'
import type { FailedSeed } from './shrink-attempt'
import type {
  AroundEachListener,
  File,
  FileSpecification,
  RegisteredAroundAllListener,
  SequenceHooks,
  Suite,
  SuiteHooks,
  Task,
  TaskMeta,
  TaskResult,
  TaskResultAttempt,
  TaskEventData,
  TaskEventPack,
  TaskResultPack,
  TaskState,
  TaskUpdateEvent,
  Test,
  TestContext,
  TestTryOptions,
  VitestRunner,
  WriteableTestContext,
} from './types'
import { processError } from '@vitest/utils/error' // TODO: load dynamically
import { RandomTape } from '@vitest/utils/random-tape'
import { getSafeTimers } from '@vitest/utils/timers'
import { limitConcurrency } from '../../utils/limit-concurrency'
import { getRepeatSeed } from '../../utils/random'
import { countSameFailures, getRepeatRun, getRetryCount, hasFailed } from '../../utils/tasks'
import {
  beginDomProbePhase,
  DOM_PROBE_PHASE_RUN,
  endDomProbePhase,
  isDomProbeInstalled,
} from '../dom-probe'
import { collectTests } from './collect'
import { abortContextSignal, resetContextSignal } from './context'
import { createRandomCallLog, findDivergence } from './divergence'
import {
  AroundHookMultipleCallsError,
  AroundHookSetupError,
  AroundHookTeardownError,
  PendingError,
  TestRunAbortError,
} from './errors'
import { RandomExample } from './example'
import { getTestFakes, restoreTestFakes } from './fakes'
import {
  callFixtureCleanup,
  callFixtureCleanupFrom,
  callFixtureCleanups,
  getFixtureCleanupCount,
  setupScopedFixtures,
  TestFixtures,
} from './fixture'
import {
  getAroundHookStackTrace,
  getAroundHookTimeout,
  getBeforeHookCleanupCallback,
} from './hooks'
import { getFn, getHooks } from './map'
import {
  createRepeatsResult,
  createShuffleRandom,
  getAttemptRandomStates,
  getAttemptSeed,
  getExampleSeed,
  getTestExamples,
  getUnusedExampleError,
  hasSeededRepeats,
  readsAttemptInput,
  releaseAttemptRandomStates,
  runParallelHooks,
  startSeedAttempt,
} from './seed'
import {
  createAttemptTape,
  createReplayTape,
  getShrinkTime,
  isTimeoutError,
  selectFailedSeed,
  shrinkFailedSeeds,
} from './shrink-attempt'
import { finishSometimesCheck, startSometimesCheck } from './sometimes'
import {
  addRunningTest,
  getCurrentContext,
  getRunningTests,
  runInCurrentContext,
  setCurrentTest,
} from './test-state'
import { partitionSuiteChildren } from './utils/suite'

const now = globalThis.performance
  ? globalThis.performance.now.bind(globalThis.performance)
  : Date.now
const unixNow = Date.now
const { clearTimeout, setTimeout } = getSafeTimers()
// the report prints these forks of a tape that does not fit, and the count of the others
const MAX_TAPE_MISMATCHES = 3
let limitMaxConcurrency: ConcurrencyLimiter
let limitTestConcurrency: ConcurrencyLimiter

function getRetryDelay(retry: number | { delay?: number } | undefined): number {
  if (retry === undefined) {
    return 0
  }
  if (typeof retry === 'number') {
    return 0
  }
  return retry.delay ?? 0
}

function getRetryCondition(
  retry: number | { condition?: RegExp | ((error: TestError) => boolean) } | undefined,
): RegExp | ((error: TestError) => boolean) | undefined {
  if (retry === undefined) {
    return undefined
  }
  if (typeof retry === 'number') {
    return undefined
  }
  return retry.condition
}

function updateSuiteHookState(
  task: Task,
  name: keyof SuiteHooks,
  state: TaskState,
  runner: VitestRunner,
) {
  if (!task.result) {
    task.result = { state: 'run' }
  }
  if (!task.result.hooks) {
    task.result.hooks = {}
  }
  const suiteHooks = task.result.hooks
  if (suiteHooks) {
    suiteHooks[name] = state

    let event: TaskUpdateEvent = state === 'run' ? 'before-hook-start' : 'before-hook-end'

    if (name === 'afterAll' || name === 'afterEach') {
      event = state === 'run' ? 'after-hook-start' : 'after-hook-end'
    }

    updateTask(event, task, runner)
  }
}

function getSuiteHooks(suite: Suite, name: keyof SuiteHooks, sequence: SequenceHooks) {
  const hooks = getHooks(suite)[name]
  if (sequence === 'stack' && (name === 'afterAll' || name === 'afterEach')) {
    return hooks.slice().reverse()
  }
  return hooks
}

async function callTestHooks(
  runner: VitestRunner,
  test: Test,
  hooks: ((context: TestContext) => Awaitable<void>)[],
  sequence: SequenceHooks,
) {
  if (sequence === 'stack') {
    hooks = hooks.slice().reverse()
  }

  if (!hooks.length) {
    return
  }

  const context = test.context as WriteableTestContext

  const onTestFailed = test.context.onTestFailed
  const onTestFinished = test.context.onTestFinished
  context.onTestFailed = () => {
    throw new Error(`Cannot call "onTestFailed" inside a test hook.`)
  }
  context.onTestFinished = () => {
    throw new Error(`Cannot call "onTestFinished" inside a test hook.`)
  }

  if (sequence === 'parallel') {
    try {
      await runParallelHooks(hooks.length, () =>
        Promise.all(hooks.map((fn) => limitMaxConcurrency(() => fn(test.context)))),
      )
    } catch (e) {
      failTask(test.result!, e, runner.config._diffOptions)
    }
  } else {
    for (const fn of hooks) {
      try {
        await limitMaxConcurrency(() => fn(test.context))
      } catch (e) {
        failTask(test.result!, e, runner.config._diffOptions)
      }
    }
  }

  context.onTestFailed = onTestFailed
  context.onTestFinished = onTestFinished
}

async function callSuiteHook<T extends keyof SuiteHooks>(
  suite: Suite,
  currentTask: Task,
  name: T,
  runner: VitestRunner,
  args: SuiteHooks[T][0] extends (...args: infer A) => Awaitable<any> ? A : never,
  cleanups: unknown[] = [],
): Promise<void> {
  const sequence = runner.config.sequence.hooks

  // stop at file level
  const parentSuite: Suite | null = 'filepath' in suite ? null : suite.suite || suite.file

  if (name === 'beforeEach' && parentSuite) {
    await callSuiteHook(parentSuite, currentTask, name, runner, args, cleanups)
  }

  const hooks = getSuiteHooks(suite, name, sequence)

  if (hooks.length > 0) {
    updateSuiteHookState(currentTask, name, 'run', runner)
  }

  async function runHook(hook: Function) {
    return limitMaxConcurrency(async () => {
      return getBeforeHookCleanupCallback(
        hook,
        await hook(...args),
        name === 'beforeEach' ? (args[0] as TestContext) : undefined,
      )
    })
  }

  if (sequence === 'parallel') {
    const results = await runParallelHooks(hooks.length, () =>
      Promise.allSettled(hooks.map((hook) => runHook(hook))),
    )
    // hooks can reject with the same `signal.reason`
    const errors = new Set<unknown>()
    for (const result of results) {
      if (result.status === 'fulfilled') {
        cleanups.push(result.value)
      } else {
        errors.add(result.reason)
      }
    }
    if (errors.size === 1) {
      throw [...errors][0]
    }
    if (errors.size > 1) {
      throw new AggregateError([...errors], `Multiple "${name}" hooks failed.`)
    }
  } else {
    for (const hook of hooks) {
      cleanups.push(await runHook(hook))
    }
  }

  if (hooks.length > 0) {
    updateSuiteHookState(currentTask, name, 'pass', runner)
  }

  if (name === 'afterEach' && parentSuite) {
    await callSuiteHook(parentSuite, currentTask, name, runner, args)
  }
}

function getAroundEachHooks(suite: Suite): AroundEachListener[] {
  const hooks: AroundEachListener[] = []
  const parentSuite: Suite | null = 'filepath' in suite ? null : suite.suite || suite.file
  if (parentSuite) {
    hooks.push(...getAroundEachHooks(parentSuite))
  }
  hooks.push(...getHooks(suite).aroundEach)
  return hooks
}

function getAroundAllHooks(suite: Suite): RegisteredAroundAllListener[] {
  return getHooks(suite).aroundAll
}

interface AroundHooksOptions<THook extends Function> {
  hooks: THook[]
  hookName: 'aroundEach' | 'aroundAll'
  callbackName: 'runTest()' | 'runSuite()'
  onTimeout?: (error: Error) => void
  invokeHook: (hook: THook, use: () => Promise<void>) => Awaitable<unknown>
}

function makeAroundHookTimeoutError(
  hookName: string,
  phase: 'setup' | 'teardown',
  timeout: number,
  stackTraceError?: Error,
) {
  const message = `The ${phase} phase of "${hookName}" hook timed out after ${timeout}ms.`
  const ErrorClass = phase === 'setup' ? AroundHookSetupError : AroundHookTeardownError
  const error = new ErrorClass(message)
  if (stackTraceError?.stack) {
    error.stack = stackTraceError.stack.replace(stackTraceError.message, error.message)
  }
  return error
}

async function callAroundHooks<THook extends Function>(
  runInner: () => Promise<void>,
  options: AroundHooksOptions<THook>,
): Promise<void> {
  const { hooks, hookName, callbackName, onTimeout, invokeHook } = options

  if (!hooks.length) {
    await runInner()
    return
  }

  const hookErrors: unknown[] = []

  const createTimeoutPromise = (
    timeout: number,
    phase: 'setup' | 'teardown',
    stackTraceError: Error | undefined,
  ): { promise: Promise<never>; isTimedOut: () => boolean; clear: () => void } => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedout = false

    const promise = new Promise<never>((_, reject) => {
      if (timeout > 0 && timeout !== Number.POSITIVE_INFINITY) {
        timer = setTimeout(() => {
          timedout = true
          const error = makeAroundHookTimeoutError(hookName, phase, timeout, stackTraceError)
          onTimeout?.(error)
          reject(error)
        }, timeout)
        timer.unref?.()
      }
    })

    const clear = () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    return { promise, clear, isTimedOut: () => timedout }
  }

  const runNextHook = async (index: number): Promise<void> => {
    if (index >= hooks.length) {
      return runInner()
    }

    const hook = hooks[index]
    const timeout = getAroundHookTimeout(hook)
    const stackTraceError = getAroundHookStackTrace(hook)

    let useCalled = false
    let setupTimeout: ReturnType<typeof createTimeoutPromise>
    let teardownTimeout: ReturnType<typeof createTimeoutPromise> | undefined
    let setupLimitConcurrencyRelease: (() => void) | undefined
    let teardownLimitConcurrencyRelease: (() => void) | undefined

    // Promise that resolves when use() is called (setup phase complete)
    let resolveUseCalled!: () => void
    const useCalledPromise = new Promise<void>((resolve) => {
      resolveUseCalled = resolve
    })

    // Promise that resolves when use() returns (inner hooks complete, teardown phase starts)
    let resolveUseReturned!: () => void
    const useReturnedPromise = new Promise<void>((resolve) => {
      resolveUseReturned = resolve
    })

    // Promise that resolves when hook completes
    let resolveHookComplete!: () => void
    let rejectHookComplete!: (error: Error) => void
    const hookCompletePromise = new Promise<void>((resolve, reject) => {
      resolveHookComplete = resolve
      rejectHookComplete = reject
    })

    const use = async () => {
      // shouldn't continue to next (runTest/Suite or inner aroundEach/All) when aroundEach/All setup timed out.
      if (setupTimeout.isTimedOut()) {
        // we can throw any error to bail out.
        // this error is not seen by end users since `runNextHook` already rejected with timeout error
        // and this error is caught by `rejectHookComplete`.
        throw new Error('__VITEST_INTERNAL_AROUND_HOOK_ABORT__')
      }

      if (useCalled) {
        throw new AroundHookMultipleCallsError(
          `The \`${callbackName}\` callback was called multiple times in the \`${hookName}\` hook. ` +
            `The callback can only be called once per hook.`,
        )
      }
      useCalled = true
      resolveUseCalled()

      // Setup phase completed - clear setup timer
      setupTimeout.clear()
      setupLimitConcurrencyRelease?.()

      // Run inner hooks - don't time this against our teardown timeout
      await runNextHook(index + 1).catch((e) => hookErrors.push(e))

      teardownLimitConcurrencyRelease = await limitMaxConcurrency.acquire()

      // Start teardown timer after inner hooks complete - only times this hook's teardown code
      teardownTimeout = createTimeoutPromise(timeout, 'teardown', stackTraceError)

      // Signal that use() is returning (teardown phase starting)
      resolveUseReturned()
    }

    setupLimitConcurrencyRelease = await limitMaxConcurrency.acquire()

    // Start setup timeout
    setupTimeout = createTimeoutPromise(timeout, 'setup', stackTraceError)

    // Run the hook in the background
    ;(async () => {
      try {
        await invokeHook(hook, use)
        if (!useCalled) {
          throw new AroundHookSetupError(
            `The \`${callbackName}\` callback was not called in the \`${hookName}\` hook. ` +
              `Make sure to call \`${callbackName}\` to run the ${hookName === 'aroundEach' ? 'test' : 'suite'}.`,
          )
        }
        resolveHookComplete()
      } catch (error) {
        rejectHookComplete(error as Error)
      } finally {
        setupLimitConcurrencyRelease?.()
        teardownLimitConcurrencyRelease?.()
      }
    })()

    // Wait for either: use() to be called OR hook to complete (error) OR setup timeout
    try {
      await Promise.race([useCalledPromise, hookCompletePromise, setupTimeout.promise])
    } finally {
      setupLimitConcurrencyRelease?.()
      setupTimeout.clear()
    }

    // Wait for use() to return (inner hooks complete) OR hook to complete (error during inner hooks)
    await Promise.race([useReturnedPromise, hookCompletePromise])

    // Now teardownTimeout is guaranteed to be set
    // Wait for hook to complete (teardown) OR teardown timeout
    try {
      await Promise.race([hookCompletePromise, teardownTimeout?.promise])
    } finally {
      teardownLimitConcurrencyRelease?.()
      teardownTimeout?.clear()
    }
  }

  await runNextHook(0).catch((e) => hookErrors.push(e))

  if (hookErrors.length > 0) {
    throw hookErrors
  }
}

async function callAroundAllHooks(suite: Suite, runSuiteInner: () => Promise<void>): Promise<void> {
  await callAroundHooks(runSuiteInner, {
    hooks: getAroundAllHooks(suite),
    hookName: 'aroundAll',
    callbackName: 'runSuite()',
    invokeHook: (hook, use) => hook(use, suite),
  })
}

async function callAroundEachHooks(
  suite: Suite,
  test: Test,
  runTest: (fixtureCheckpoint: number) => Promise<void>,
): Promise<void> {
  await callAroundHooks(
    // Take checkpoint right before runTest - at this point all aroundEach fixtures
    // have been resolved, so we can correctly identify which fixtures belong to
    // aroundEach (before checkpoint) vs inside runTest (after checkpoint)
    () => runTest(getFixtureCleanupCount(test.context)),
    {
      hooks: getAroundEachHooks(suite),
      hookName: 'aroundEach',
      callbackName: 'runTest()',
      onTimeout: (error) => abortContextSignal(test.context, error),
      invokeHook: (hook, use) => hook(use, test.context, suite),
    },
  )
}

const packs = new Map<string, [TaskResult | undefined, TaskMeta]>()
const eventsPacks: TaskEventPack[] = []
const pendingTasksUpdates: Promise<void>[] = []

function sendTasksUpdate(runner: VitestRunner): void {
  if (packs.size) {
    const taskPacks = Array.from(packs).map<TaskResultPack>(([id, task]) => {
      return [id, task[0], task[1]]
    })
    const p = runner.onTaskUpdate?.(taskPacks, eventsPacks)
    if (p) {
      pendingTasksUpdates.push(p)
      // remove successful promise to not grow array indefinitely,
      // but keep rejections so finishSendTasksUpdate can handle them
      p.then(
        () => pendingTasksUpdates.splice(pendingTasksUpdates.indexOf(p), 1),
        () => {},
      )
    }
    eventsPacks.length = 0
    packs.clear()
  }
}

const currentAttempts = new WeakMap<Test, { retryIndex: number; repeatIndex: number }>()

export function getCurrentAttempt(
  test: Test,
): { retryIndex: number; repeatIndex: number } | undefined {
  return currentAttempts.get(test)
}

export async function finishSendTasksUpdate(runner: VitestRunner): Promise<void> {
  sendTasksUpdate(runner)
  await Promise.all(pendingTasksUpdates)
}

function throttle<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let last = 0
  let pendingCall: ReturnType<typeof setTimeout> | undefined

  return function call(this: any, ...args: any[]) {
    const now = unixNow()
    if (now - last > ms) {
      last = now

      clearTimeout(pendingCall)
      pendingCall = undefined

      return fn.apply(this, args)
    }

    // Make sure fn is still called even if there are no further calls.
    // Run this internal timer outside the current test, so it doesn't keep
    // a finished test and its context in memory until it fires
    // ("releases matchers that setup files of previous files added" in test/e2e/test/expect-retention.test.ts)
    pendingCall ??= runInCurrentContext({ task: undefined }, () =>
      setTimeout(() => {
        pendingCall = undefined
        call.apply(this, args)
      }, ms),
    )
  } as any
}

// throttle based on summary reporter's DURATION_UPDATE_INTERVAL_MS
const sendTasksUpdateThrottled = throttle(sendTasksUpdate, 100)

export function updateTask(
  event: TaskUpdateEvent,
  task: Task,
  runner: VitestRunner,
  data?: TaskEventData,
): void {
  eventsPacks.push([task.id, event, data])
  packs.set(task.id, [task.result, task.meta])
  sendTasksUpdateThrottled(runner)
}

async function callCleanupHooks(runner: VitestRunner, cleanups: unknown[]) {
  const sequence = runner.config.sequence.hooks

  if (sequence === 'stack') {
    cleanups = cleanups.slice().reverse()
  }

  if (sequence === 'parallel') {
    const fns = cleanups.filter((fn) => typeof fn === 'function')
    await runParallelHooks(fns.length, () =>
      Promise.all(fns.map((fn) => limitMaxConcurrency(() => fn()))),
    )
  } else {
    for (const fn of cleanups) {
      if (typeof fn !== 'function') {
        continue
      }
      await limitMaxConcurrency(() => fn())
    }
  }
}

/**
 * Determines if a test should be retried based on its retryCondition configuration
 */
function passesRetryCondition(retry: Test['retry'], errors: TestError[] | undefined): boolean {
  const condition = getRetryCondition(retry)

  const error = errors?.at(-1)

  if (error == null) {
    return false
  }

  if (!condition) {
    return true
  }

  if (condition instanceof RegExp) {
    return condition.test(error.message || '')
  } else if (typeof condition === 'function') {
    return condition(error)
  }

  return false
}

// the hooks, the fixtures and the function of a single attempt. Returns `false` if the fakes of the test
// or the fixtures that start before them fail, so the test does not run
export function runTestAttempt(
  test: Test,
  runner: VitestRunner,
  options: TestTryOptions,
): Promise<boolean> {
  return runInCurrentContext({ ...getCurrentContext(), task: test, attempt: options }, () =>
    runTestAttemptInContext(test, runner, options),
  )
}

async function runTestAttemptInContext(
  test: Test,
  runner: VitestRunner,
  options: TestTryOptions,
): Promise<boolean> {
  try {
    // a fixture that starts with fake timers would lose its timers at the end of the test
    if (getTestFakes(test)?.timers) {
      await setupScopedFixtures(test)
    }
    runner._useTestFakes?.(test)
  } catch (error) {
    restoreTestFakes(test)
    failTask(test.result!, error, runner.config._diffOptions)
    return false
  }
  try {
    await runAttemptHooksAndTest(test, runner, options)
  } finally {
    restoreTestFakes(test)
  }
  try {
    await runner.onAfterRetryTask?.(test, options)
  } catch (e) {
    failTask(test.result!, e, runner.config._diffOptions)
  }
  return true
}

async function runAttemptHooksAndTest(
  test: Test,
  runner: VitestRunner,
  options: TestTryOptions,
): Promise<void> {
  const suite = test.suite || test.file
  const $ = runner.trace!
  const beforeEachCleanups: unknown[] = []
  // fixtureCheckpoint is passed by callAroundEachHooks - it represents the count
  // of fixture cleanup functions AFTER all aroundEach fixtures have been resolved
  // but BEFORE the test runs. This allows us to clean up only fixtures created
  // inside runTest while preserving aroundEach fixtures for teardown.
  try {
    await runner.onBeforeTryTask?.(test, options)
    await callAroundEachHooks(suite, test, async (fixtureCheckpoint) => {
      try {
        test.result!.repeatCount = options.repeats

        await $('test.beforeEach', () =>
          callSuiteHook(
            suite,
            test,
            'beforeEach',
            runner,
            [test.context, suite],
            beforeEachCleanups,
          ),
        )

        if (runner.runTask) {
          await $('test.callback', () => limitMaxConcurrency(() => runner.runTask!(test)))
        } else {
          const fn = getFn(test)
          if (!fn) {
            throw new Error('Test function is not found. Did you add it using `setFn`?')
          }
          await $('test.callback', () => limitMaxConcurrency(() => fn()))
        }

        await runner.onAfterTryTask?.(test, options)

        if (test.result!.state !== 'fail') {
          test.result!.state = 'pass'
        }
      } catch (e) {
        failTask(test.result!, e, runner.config._diffOptions)
      }

      try {
        await runner.onTaskFinished?.(test)
      } catch (e) {
        failTask(test.result!, e, runner.config._diffOptions)
      }

      try {
        await $('test.afterEach', () =>
          callSuiteHook(suite, test, 'afterEach', runner, [test.context, suite]),
        )
        if (beforeEachCleanups.length) {
          await $('test.cleanup', () => callCleanupHooks(runner, beforeEachCleanups))
        }
        // Only clean up fixtures created inside runTest (after the checkpoint)
        // Fixtures created for aroundEach will be cleaned up after aroundEach teardown
        await callFixtureCleanupFrom(test.context, fixtureCheckpoint)
      } catch (e) {
        failTask(test.result!, e, runner.config._diffOptions)
      }

      if (test.onFinished?.length) {
        await $('test.onFinished', () => callTestHooks(runner, test, test.onFinished!, 'stack'))
      }

      if (test.result!.state === 'fail' && test.onFailed?.length) {
        await $('test.onFailed', () =>
          callTestHooks(runner, test, test.onFailed!, runner.config.sequence.hooks),
        )
      }

      test.onFailed = undefined
      test.onFinished = undefined
    })
  } catch (error) {
    failTask(test.result!, error, runner.config._diffOptions)
  }

  // Clean up fixtures that were created for aroundEach (before the checkpoint)
  // This runs after aroundEach teardown has completed
  try {
    await callFixtureCleanup(test.context)
  } catch (e) {
    failTask(test.result!, e, runner.config._diffOptions)
  }
}

async function runTest(test: Test, runner: VitestRunner): Promise<void> {
  await runner.onBeforeRunTask?.(test)

  if (test.mode !== 'run' && test.mode !== 'queued') {
    updateTask('test-prepare', test, runner)
    updateTask('test-finished', test, runner)
    return
  }

  if (test.result?.state === 'fail') {
    // should not be possible to get here, I think this is just copy pasted from suite
    // TODO: maybe someone fails tests in `beforeAll` hooks?
    // https://github.com/vitest-dev/vitest/pull/7069
    updateTask('test-failed-early', test, runner)
    return
  }

  const start = now()

  test.result = {
    state: 'run',
    startTime: unixNow(),
    retryCount: 0,
    attempts: [],
  }
  updateTask('test-prepare', test, runner)

  const cleanupRunningTest = addRunningTest(test)
  setCurrentTest(test)

  const repeatRuns = createRepeatsResult(test, runner.config)
  if (repeatRuns) {
    test.result.repeats = repeatRuns
  }
  const shrinkTime = getShrinkTime(test, runner.config)
  // Without `retry`, a failed seed runs one more time to check that it fails with the same error.
  // This run records the random values for the search.
  const replaysFailedSeed =
    !getRetryCount(test.retry) &&
    (!!repeatRuns || (shrinkTime != null && !runner.config.replaySeed))
  const retryOptions = replaysFailedSeed ? 1 : test.retry
  const searchesFakes = hasSeededRepeats(test)
  const repeats = runner.config.replaySeed ? 0 : (test.repeats ?? 0)
  // the runs of `seeds` and `examples` alone do not check the labels
  if (repeatRuns && repeats > repeatRuns.seeds.length + repeatRuns.examples) {
    startSometimesCheck(test)
  }
  const examples = repeatRuns?.examples ? getTestExamples(test) : undefined
  let finishedRepeats = 0
  let hasFailedRepeat = false
  let hasPassedRepeat = false
  let cancelled = false
  // the next runs would fail in the same way
  let stopped = false
  let skipNote: string | undefined
  let tape: RandomTape | undefined
  const failedSeeds = new Map<string, FailedSeed>()
  for (let repeatCount = 0; repeatCount <= repeats; repeatCount++) {
    let callLog: RandomCallLog | undefined
    let failedRunStates: Map<string, string> | undefined
    const { example: exampleIndex, repeat: seedIndex } = getRepeatRun(repeatRuns, repeatCount)
    const example = exampleIndex === undefined ? undefined : examples?.[exampleIndex]
    // without repeats, the seed is the key of the test, or the seed of `--replay-seed`
    const seed =
      exampleIndex !== undefined
        ? getExampleSeed(test, exampleIndex)
        : repeatRuns
          ? getRepeatSeed(repeatRuns, repeatCount)
          : runner.config.replaySeed
    // Force widening to TaskState because TypeScript cannot track mutations made by hooks and the test.
    test.result.state = 'run' as TaskState
    cancelled = false
    // the replay checks a seed, and an example has no seed
    const retry = replaysFailedSeed && exampleIndex !== undefined ? 0 : getRetryCount(retryOptions)
    // an entry `<seed>:<tape>` in `seeds`
    const keptTape = repeatRuns && seedIndex !== undefined ? test.tapes?.[seedIndex] : undefined
    for (let retryCount = 0; retryCount <= retry; retryCount++) {
      if (retryCount > 0 || repeatCount > 0) {
        resetContextSignal(test.context)
      }
      const isReplay = replaysFailedSeed && retryCount > 0
      // an example is not searched
      const recordsTape =
        exampleIndex === undefined && shrinkTime != null && (!replaysFailedSeed || isReplay)
      // the replay keeps its random calls, to compare them with one more run if it does not fail
      // again in the same way
      callLog = isReplay ? createRandomCallLog() : undefined
      tape = keptTape
        ? createReplayTape(keptTape, callLog?.tapeOptions)
        : createAttemptTape(runner.config, recordsTape, callLog?.tapeOptions)
      // without repeats, the first run counts its reads, so that a test that read only fake values
      // gets no replay and no search
      const countsReads = replaysFailedSeed && !repeatRuns && !isReplay && !searchesFakes
      startSeedAttempt(
        test,
        seed,
        tape,
        example ? new RandomExample(example) : undefined,
        countsReads,
      )
      currentAttempts.set(test, { retryIndex: retryCount, repeatIndex: repeatCount })
      const attemptStart = now()
      const attemptStartTime = unixNow()
      const attemptErrorsStart = test.result.errors?.length ?? 0
      const recordAttempt = (state: TaskResultAttempt['state']): TaskResultAttempt | undefined => {
        const errors = test.result!.errors?.slice(attemptErrorsStart)
        const duration = now() - attemptStart
        const attemptSeed = getAttemptSeed(test)
        // the tape matters only for a test that read its random values
        const replayedTape =
          attemptSeed != null ? (keptTape ?? runner.config.replayTape) : undefined
        const tapeMismatch = replayedTape ? tape?.getMismatch(MAX_TAPE_MISMATCHES) : undefined
        if (repeatRuns && retryCount === 0) {
          repeatRuns.startTimes.push(attemptStartTime)
          repeatRuns.durations.push(duration)
          repeatRuns.seeded.push(attemptSeed != null && exampleIndex === undefined)
          // this is a memory optimization, `TestCase.attempts()` creates
          // the attempt of a repeat that passed
          if (state === 'pass' && !errors?.length && !tapeMismatch) {
            return undefined
          }
        }
        const attempt: TaskResultAttempt = {
          state,
          errors: errors?.length ? errors : undefined,
          duration,
          startTime: attemptStartTime,
          retryIndex: retryCount,
          repeatIndex: repeatCount,
        }
        if (isReplay) {
          attempt.replay = true
        }
        // the seed of an example is not printed, because the example sets the values
        if (exampleIndex !== undefined) {
          attempt.example = exampleIndex
        } else if (attemptSeed != null) {
          attempt.seed = attemptSeed
        }
        if (replayedTape) {
          attempt.tape = replayedTape
        }
        if (tapeMismatch) {
          attempt.tapeMismatch = tapeMismatch
        }
        test.result!.attempts!.push(attempt)
        return attempt
      }
      if (!(await runTestAttempt(test, runner, { retry: retryCount, repeats: repeatCount }))) {
        recordAttempt('fail')
        stopped = true
        break
      }

      // skipped with new PendingError, or cancelled
      if (test.result.pending || test.result.state === 'skip') {
        test.result.errors?.splice(attemptErrorsStart)
        if (!test.result.errors?.length) {
          test.result.errors = undefined
        }
        recordAttempt('skip')
        cancelled = !test.result.pending
        skipNote = test.result.note
        test.result.pending = undefined
        test.result.note = undefined
        // a skip ends only this repeat, and the replay does not change the result of the failed run
        test.result.state = isReplay ? 'fail' : 'skip'
        break
      }

      // if test is marked to be failed, flip the result unless `TestSyntaxError` is present
      if (test.fails) {
        if (test.result.state === 'pass') {
          const error = processError(new Error('Expect test to fail'))
          test.result.state = 'fail'
          test.result.errors ??= []
          test.result.errors.push(error)
        } else if (
          !test.result.errors?.slice(attemptErrorsStart).some((e) => e.__vitest_test_syntax_error__)
        ) {
          test.result.state = 'pass'
          test.result.errors?.splice(attemptErrorsStart)
          if (!test.result.errors?.length) {
            test.result.errors = undefined
          }
        }
      }
      if (exampleIndex !== undefined && test.result.state === 'pass') {
        const error = getUnusedExampleError(test, exampleIndex)
        if (error) {
          failTask(test.result, error, runner.config._diffOptions)
        }
      }
      const attempt = recordAttempt(test.result.state === 'pass' ? 'pass' : 'fail')
      if (retryCount === 0) {
        finishedRepeats++
      }
      if (isReplay) {
        // the replay does not change the result of the failed run
        test.result.state = 'fail'
        // the errors of the replay stay only in its attempt, so each failed run has its errors
        // once in the errors of the test
        test.result.errors?.splice(attemptErrorsStart)
        const runs = test.result.attempts!.filter((run) => run.repeatIndex === repeatCount)
        if (
          callLog &&
          tape &&
          failedRunStates &&
          attempt?.seed &&
          countSameFailures(runs) < runs.length &&
          !runs.some((run) => isTimeoutError(run.errors?.[0])) &&
          !(test.context.signal.reason instanceof TestRunAbortError)
        ) {
          attempt.divergence = await findDivergence(
            test,
            runner,
            failedRunStates,
            attempt,
            tape,
            callLog,
            (options) =>
              keptTape
                ? createReplayTape(keptTape, options)
                : new RandomTape({ ...options, record: false }),
          )
        }
      } else if (replaysFailedSeed && test.result.state === 'fail') {
        // the replay compares its random values with the values of the failed run
        failedRunStates = getAttemptRandomStates(test)
      }
      if (test.result.state === 'pass') {
        break
      }

      if (retryCount < retry) {
        // the replay checks only a repeat that used its seed and did not time out, because the
        // replay could take the full timeout again. A test without repeats replays only for the
        // search
        if (
          replaysFailedSeed &&
          (getAttemptSeed(test) == null ||
            isTimeoutError(test.result.errors?.[attemptErrorsStart]) ||
            (!repeatRuns && !searchesFakes && !readsAttemptInput(test)))
        ) {
          break
        }

        const shouldRetry = passesRetryCondition(retryOptions, test.result.errors)

        if (!shouldRetry) {
          break
        }

        test.result.state = 'run'
        if (!replaysFailedSeed) {
          test.result.retryCount = (test.result.retryCount ?? 0) + 1
        }

        const delay = getRetryDelay(retryOptions)
        if (delay > 0) {
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      }

      // update retry info
      updateTask('test-retried', test, runner)
    }
    // the tape of the replay stays with the test and in the search, but not the stacks of its calls
    callLog?.calls.splice(0)

    if (test.result.state === 'fail') {
      hasFailedRepeat = true
      if (!stopped && shrinkTime != null && (searchesFakes || readsAttemptInput(test))) {
        selectFailedSeed(failedSeeds, test, repeatCount, keptTape ? undefined : tape)
      }
      // `bail` stops the next repeats and the search
      if (repeatCount < repeats || failedSeeds.size) {
        await runner._cancelIfBailReached?.(test)
      }
    } else if (test.result.state === 'pass') {
      hasPassedRepeat = true
    }
    if (stopped || test.context.signal.reason instanceof TestRunAbortError) {
      break
    }
  }

  const neverTrue = finishSometimesCheck(
    test,
    stopped || test.context.signal.reason instanceof TestRunAbortError ? 0 : finishedRepeats,
  )
  if (neverTrue.length) {
    failTask(test.result, neverTrue, runner.config._diffOptions)
  }
  const failed = hasFailedRepeat || neverTrue.length > 0

  let searchDuration = 0
  if (shrinkTime != null && failedSeeds.size) {
    const searchStart = now()
    await shrinkFailedSeeds(test, runner, [...failedSeeds.values()], shrinkTime)
    searchDuration = now() - searchStart
  }
  releaseAttemptRandomStates(test)

  // the test is skipped only if every repeat is skipped, or if the run was cancelled
  if (!failed && (cancelled || !hasPassedRepeat)) {
    test.mode = 'skip'
    test.result = {
      state: 'skip',
      note: skipNote,
      pending: true,
      duration: now() - start,
      attempts: test.result.attempts,
      repeats: test.result.repeats,
    }
    updateTask('test-finished', test, runner)
    setCurrentTest(undefined)
    cleanupRunningTest()
    return
  }

  test.result.state = failed ? 'fail' : 'pass'

  cleanupRunningTest()
  setCurrentTest(undefined)

  // the reporters show the time of the search separately
  test.result.duration = now() - start - searchDuration

  await runner.onAfterRunTask?.(test)

  updateTask('test-finished', test, runner)
}

function failTask(result: TaskResult, err: unknown, diffOptions: DiffOptions | undefined) {
  if (err instanceof PendingError) {
    result.state = 'skip'
    result.note = err.note
    result.pending = true
    return
  }

  if (err instanceof TestRunAbortError) {
    result.state = 'skip'
    result.note = err.message
    return
  }

  result.state = 'fail'
  const errors = Array.isArray(err) ? err : [err]
  for (const e of errors) {
    const errors =
      e instanceof AggregateError
        ? e.errors.map((e) => processError(e, diffOptions))
        : [processError(e, diffOptions)]
    result.errors ??= []
    result.errors.push(...errors)
  }
}

function markTasksAsSkipped(suite: Suite, runner: VitestRunner) {
  suite.tasks.forEach((t) => {
    t.mode = 'skip'
    t.result = { ...t.result, state: 'skip' }
    updateTask('test-finished', t, runner)
    if (t.type === 'suite') {
      markTasksAsSkipped(t, runner)
    }
  })
}

function markPendingTasksAsSkipped(suite: Suite, runner: VitestRunner, note?: string) {
  suite.tasks.forEach((t) => {
    if (!t.result || t.result.state === 'run') {
      t.mode = 'skip'
      t.result = { ...t.result, state: 'skip', note }
      updateTask('test-cancel', t, runner)
    }

    if (t.type === 'suite') {
      markPendingTasksAsSkipped(t, runner, note)
    }
  })
}

function isFileSuite(suite: Suite): suite is File {
  return 'filepath' in suite
}

async function runSuite(suite: Suite, runner: VitestRunner): Promise<void> {
  await runner.onBeforeRunSuite?.(suite)

  if (suite.result?.state === 'fail') {
    markTasksAsSkipped(suite, runner)
    // failed during collection
    updateTask('suite-failed-early', suite, runner)
    return
  }

  const start = now()

  const mode = suite.mode

  suite.result = {
    state: mode === 'skip' || mode === 'todo' ? mode : 'run',
    startTime: unixNow(),
  }
  const $ = runner.trace!

  updateTask('suite-prepare', suite, runner)

  const beforeAllCleanups: unknown[] = []

  if (suite.mode === 'skip') {
    suite.result.state = 'skip'

    updateTask('suite-finished', suite, runner)
  } else if (suite.mode === 'todo') {
    suite.result.state = 'todo'

    updateTask('suite-finished', suite, runner)
  } else {
    let suiteRan = false

    try {
      await callAroundAllHooks(suite, async () => {
        suiteRan = true
        try {
          // beforeAll
          try {
            await $('suite.beforeAll', () =>
              callSuiteHook(suite, suite, 'beforeAll', runner, [suite], beforeAllCleanups),
            )
          } catch (e) {
            failTask(suite.result!, e, runner.config._diffOptions)
            markTasksAsSkipped(suite, runner)
            return
          }

          // run suite children
          if (runner.runSuite) {
            await runner.runSuite(suite)
          } else {
            let shuffleRandom: RandomSource | undefined
            for (let tasksGroup of partitionSuiteChildren(suite)) {
              if (tasksGroup[0].concurrent === true) {
                const groupLimiter = limitConcurrency(runner.config.maxConcurrency)
                await Promise.all(
                  tasksGroup.map((c) => groupLimiter(() => runSuiteChild(c, runner))),
                )
              } else {
                if (suite.shuffle) {
                  const random = (shuffleRandom ??= createShuffleRandom(suite, runner))
                  // run describe block independently from tests
                  const suites = tasksGroup.filter((group) => group.type === 'suite')
                  const tests = tasksGroup.filter((group) => group.type === 'test')
                  tasksGroup = random
                    .shuffle<Task[]>([suites, tests])
                    .flatMap((group) => random.shuffle(group))
                }
                for (const c of tasksGroup) {
                  await runSuiteChild(c, runner)
                }
              }
            }
          }
        } finally {
          // afterAll runs even if beforeAll or suite children fail
          try {
            await $('suite.afterAll', () =>
              callSuiteHook(suite, suite, 'afterAll', runner, [suite]),
            )
            if (beforeAllCleanups.length) {
              await $('suite.cleanup', () => callCleanupHooks(runner, beforeAllCleanups))
            }
            if (suite.file === suite) {
              await callFixtureCleanups(TestFixtures.getFileContexts(suite.file))
            }
          } catch (e) {
            failTask(suite.result!, e, runner.config._diffOptions)
          }
        }
      })
    } catch (e) {
      // mark tasks as skipped if aroundAll failed before the suite callback was executed
      if (!suiteRan) {
        markTasksAsSkipped(suite, runner)
      }
      failTask(suite.result!, e, runner.config._diffOptions)
    }

    if (suite.mode === 'run' || suite.mode === 'queued') {
      if (!runner.config.passWithNoTests && !suite.containsTest) {
        suite.result.state = 'fail'
        if (!suite.result.errors?.length) {
          const error = processError(new Error(`No test found in suite ${suite.name}`))
          suite.result.errors = [error]
        }
      } else if (hasFailed(suite)) {
        suite.result.state = 'fail'
      } else {
        suite.result.state = 'pass'
      }
    }

    suite.result.duration = now() - start
    if (isFileSuite(suite) && isDomProbeInstalled() && typeof suite._domUsed === 'boolean') {
      suite.result.domUsed = suite._domUsed
      if (suite._domUsedInSetup) {
        suite.result.domUsedInSetup = true
      }
    }

    await runner.onAfterRunSuite?.(suite)

    updateTask('suite-finished', suite, runner)
  }
}

async function runSuiteChild(c: Task, runner: VitestRunner) {
  const $ = runner.trace!
  if (c.type === 'test') {
    return $(
      'run.test',
      {
        'vitest.test.id': c.id,
        'vitest.test.name': c.name,
        'vitest.test.mode': c.mode,
        'vitest.test.timeout': c.timeout,
        'code.file.path': c.file.filepath,
        'code.line.number': c.location?.line,
        'code.column.number': c.location?.column,
      },
      () => limitTestConcurrency(() => runInCurrentContext({ task: c }, () => runTest(c, runner))),
    )
  } else if (c.type === 'suite') {
    return $(
      'run.suite',
      {
        'vitest.suite.id': c.id,
        'vitest.suite.name': c.name,
        'vitest.suite.mode': c.mode,
        'code.file.path': c.file.filepath,
        'code.line.number': c.location?.line,
        'code.column.number': c.location?.column,
      },
      () => runInCurrentContext({ task: c }, () => runSuite(c, runner)),
    )
  }
}

async function runFiles(files: File[], runner: VitestRunner): Promise<void> {
  limitMaxConcurrency ??= limitConcurrency(runner.config.maxConcurrency)
  limitTestConcurrency ??= limitConcurrency(runner.config.maxConcurrency)

  for (const file of files) {
    if (!file.tasks.length && !runner.config.passWithNoTests) {
      if (!file.result?.errors?.length) {
        const error = processError(new Error(`No test suite found in file ${file.filepath}`))
        file.result = {
          state: 'fail',
          errors: [error],
        }
      }
    }
    beginDomProbePhase(file, DOM_PROBE_PHASE_RUN)
    try {
      await runner.trace!(
        'run.spec',
        {
          'code.file.path': file.filepath,
          'vitest.suite.tasks.length': file.tasks.length,
        },
        () => runInCurrentContext({ task: file }, () => runSuite(file, runner)),
      )
    } finally {
      endDomProbePhase()
    }
  }
}

function defaultTrace<T>(_: string, attributes: any, cb?: () => T): T {
  if (typeof attributes === 'function') {
    return attributes() as T
  }
  return cb!()
}

export async function startTests(
  specs: string[] | FileSpecification[],
  runner: VitestRunner,
): Promise<File[]> {
  runner.trace ??= defaultTrace
  const cancel = runner.cancel?.bind(runner)
  // Ideally, we need to have an event listener for this, but only have a runner here.
  // Adding another onCancel felt wrong (maybe it needs to be refactored)
  runner.cancel = (reason) => {
    // We intentionally create only one error since there is only one test run that can be cancelled
    const error = new TestRunAbortError('The test run was aborted by the user.', reason)
    getRunningTests().forEach((test) => {
      abortContextSignal(test.context, error)
      markPendingTasksAsSkipped(test.file, runner, error.message)
    })
    return cancel?.(reason)
  }

  try {
    const paths = specs.map((f) => (typeof f === 'string' ? f : f.filepath))
    await runner.onBeforeCollect?.(paths)

    const files = await collectTests(specs, runner)

    await runner.onCollected?.(files)
    await runner.onBeforeRunFiles?.(files)

    await runFiles(files, runner)

    await runner.onAfterRunFiles?.(files)

    await finishSendTasksUpdate(runner)

    return files
  } finally {
    runner.cancel = cancel
  }
}

async function publicCollect(
  specs: string[] | FileSpecification[],
  runner: VitestRunner,
): Promise<File[]> {
  runner.trace ??= defaultTrace

  const paths = specs.map((f) => (typeof f === 'string' ? f : f.filepath))

  await runner.onBeforeCollect?.(paths)

  const files = await collectTests(specs, runner)

  await runner.onCollected?.(files)
  return files
}

export { publicCollect as collectTests }
