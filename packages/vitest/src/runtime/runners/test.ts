import type { SpanOptions } from '@opentelemetry/api'
import type { ExpectStatic } from '@vitest/expect'
import type { Traces } from '../../utils/traces'
import type { Bench } from '../benchmark'
import type { SerializedConfig } from '../config'
import type { TestModuleRunner } from '../moduleRunner/testModuleRunner'
import type {
  CancelReason,
  File,
  ImportDuration,
  Suite,
  Task,
  Test,
  TestContext,
  TestTryOptions,
  VitestRunnerImportSource,
  VitestRunner as VitestTestRunner,
} from '../runner/types'
import { getOwnState, GLOBAL_EXPECT, setOwnState, setState } from '@vitest/expect'
import { processError } from '@vitest/utils/error'
import { forkVitestRandom } from '@vitest/utils/random-source'
import { normalize } from 'pathe'
import { createExpect } from '../../integrations/chai/index'
import { inject } from '../../integrations/inject'
import { getSnapshotClient } from '../../integrations/snapshot/chai'
import { setTaskFakeRandom, vi } from '../../integrations/vi'
import { createFileTask, getNames, getTestName, getTests } from '../../utils/tasks'
import { createBench, kFinalize } from '../benchmark'
import { rpc } from '../rpc'
import {
  getSeededStartTime,
  getTestFakes,
  hasOwnRandomFakes,
  isTimeRange,
  setTestFakesRestore,
  toTimeRange,
} from '../runner/fakes'
import { TestFixtures } from '../runner/fixture'
import { getFn, getHooks } from '../runner/map'
import { getCurrentAttempt } from '../runner/run'
import { getGlobalsRandom } from '../runner/seed'
import { createTaskCollector, getCurrentSuite } from '../runner/suite'
import { getCurrentTest, tracksCurrentTask } from '../runner/test-state'
import { createChainable } from '../runner/utils/chain'
import { matchesTags } from '../runner/utils/tags'
import { finishTraceAttempt, startTraceAttempt } from '../trace-timeline'
import { getWorkerState } from '../utils'

export class TestRunner implements VitestTestRunner {
  private snapshotClient = getSnapshotClient()
  private workerState = getWorkerState()
  private moduleRunner!: TestModuleRunner
  private cancelRun = false

  private assertionsErrors = new WeakMap<Readonly<Task>, Error>()
  private benchInstances = new WeakMap<Readonly<Task>, Bench>()
  private restoreSnapshots = new WeakMap<Readonly<Task>, () => void>()
  // tests with `fakeRandom: false` can run at the same time, so the fake comes back after the last
  private realRandomTests = 0
  private restoresFakeRandom = false

  public pool: string = this.workerState.ctx.pool
  /**
   * @internal
   */
  public _otel!: Traces
  public viteEnvironment: string
  private viteModuleRunner: boolean

  constructor(public config: SerializedConfig) {
    const environment = this.workerState.environment
    this.viteEnvironment = environment.viteEnvironment || environment.name
    this.viteModuleRunner = config.experimental.viteModuleRunner
    this.workerState.getCurrentAttempt = getCurrentAttempt
    // vm pools downgrade worker-scoped fixtures to file scope
    if (this.pool !== 'vmThreads' && this.pool !== 'vmForks') {
      this.workerState.onCleanup(TestFixtures.cleanupWorkerContexts)
    }
  }

  importFile(filepath: string, source: VitestRunnerImportSource): unknown {
    return this._otel.$(
      `vitest.module.import_${source === 'setup' ? 'setup' : 'spec'}`,
      {
        attributes: {
          'code.file.path': filepath,
        },
      },
      () => {
        if (!this.viteModuleRunner) {
          filepath = `${filepath}?vitest=${Date.now()}`
        }
        const options = this.viteModuleRunner ? { invalidate: true } : undefined
        return this.moduleRunner.import(filepath, options)
      },
    )
  }

  onCollectStart(file: File): void {
    this.workerState.current = file
    if (this.config.fakeRandom.enableGlobally) {
      // before the setup files and the test file, so that modules that keep a reference
      // to `Math.random` or `crypto` when they load keep the fake
      vi.useFakeRandom()
    }
  }

  onAfterRunFiles(_files: File[]): void {
    this.snapshotClient.clear()
    this.workerState.current = undefined
  }

  async onAfterRunSuite(suite: Suite): Promise<void> {
    if (this.config.logHeapUsage && typeof process !== 'undefined') {
      suite.result!.heap = process.memoryUsage().heapUsed
    }

    if (suite.mode !== 'skip' && 'filepath' in suite) {
      // mark snapshots in skipped tests as not obsolete
      for (const test of getTests(suite)) {
        if (test.mode === 'skip') {
          const name = getNames(test).slice(1).join(' > ')
          this.snapshotClient.skipTest(suite.file.filepath, name)
        }
      }

      const snapshotState = this.snapshotClient.getSnapshotState(suite.file.filepath)
      snapshotState.getSnapshotFiles().forEach((file) => this.workerState.dependencies?.add(file))

      const result = await this.snapshotClient.finish(suite.file.filepath)
      if (this.workerState.config.snapshotOptions.updateSnapshot === 'none' && result.unchecked) {
        let message = `Obsolete snapshots found when no snapshot update is expected.\n`
        for (const key of result.uncheckedKeys) {
          message += `· ${key}\n`
        }
        suite.result!.errors ??= []
        suite.result!.errors.push(processError(new Error(message)))
        suite.result!.state = 'fail'
      }
      await rpc().snapshotSaved(result)
    }

    if (hasOwnRandomFakes(suite)) {
      setTaskFakeRandom(suite, undefined)
    }

    this.workerState.current = suite.suite || suite.file
  }

  onAfterRunTask(test: Task): void {
    this.restoreTestSnapshots(test)
    if (this.config.logHeapUsage && typeof process !== 'undefined') {
      test.result!.heap = process.memoryUsage().heapUsed
    }

    this.workerState.current = test.suite || test.file
  }

  cancel(_reason: CancelReason): void {
    this.cancelRun = true
  }

  injectValue(key: string): any {
    // inject has a very limiting type controlled by ProvidedContext
    // some tests override it which causes the build to fail
    return (inject as any)(key)
  }

  async onBeforeRunTask(test: Task): Promise<void> {
    if (this.cancelRun) {
      test.mode = 'skip'
    }

    if (test.mode !== 'run' && test.mode !== 'queued') {
      return
    }

    this.workerState.current = test
  }

  async onBeforeRunSuite(suite: Suite): Promise<void> {
    if (this.cancelRun) {
      suite.mode = 'skip'
    }

    // initialize snapshot state before running file suite
    if (suite.mode !== 'skip' && 'filepath' in suite) {
      await this.snapshotClient.setup(suite.file.filepath, this.workerState.config.snapshotOptions)
    }

    this.workerState.current = suite
  }

  onBeforeTryTask(test: Task, options: TestTryOptions): void {
    // a run of a smaller input keeps the trace of the failed attempt
    if (this.config.experimental.traceTimeline && test.type === 'test' && !options.shrink) {
      startTraceAttempt(test, options)
    }
    clearModuleMocks(
      this.config,
      this.realRandomTests > 0,
      test.type === 'test' && getTestFakes(test)?.random === true,
      test.type === 'test' && hasOwnRandomFakes(test),
    )
    // a hidden run keeps the snapshots of the failed attempt
    if (!options.shrink) {
      this.restoreTestSnapshots(test)
    } else if (!this.restoreSnapshots.has(test)) {
      const state = this.snapshotClient.getSnapshotState(test.file.filepath)
      this.restoreSnapshots.set(test, state.saveTestState(test.id))
    }
    this.snapshotClient.clearTest(test.file.filepath, test.id)
    const assertionState = {
      assertionCalls: 0,
      isExpectingAssertions: false,
      isExpectingAssertionsError: null,
      expectedAssertionsNumber: null,
      expectedAssertionsNumberErrorGen: null,
    }
    setOwnState(
      {
        ...assertionState,
        currentTestName: getTestName(test),
        snapshotState: this.snapshotClient.getSnapshotState(test.file.filepath),
      },
      (globalThis as any)[GLOBAL_EXPECT],
    )
    if (test.type === 'test' && test.context._local) {
      setState(assertionState, test.context.expect)
    }
  }

  /**
   * @internal
   */
  _useTestFakes(test: Test): void {
    const fakes = getTestFakes(test)
    const ownRandom = hasOwnRandomFakes(test)
    if (!fakes && !ownRandom) {
      return
    }
    const restores: (() => void)[] = []
    setTestFakesRestore(test, () => restores.forEach((restore) => restore()))
    if (ownRandom) {
      setTaskFakeRandom(test, getStartFakeRandom(this.config, fakes?.random))
      restores.push(() => setTaskFakeRandom(test, undefined))
    } else if (fakes?.random === false) {
      this.realRandomTests++
      if (vi.isFakeRandom()) {
        vi.useRealRandom()
        this.restoresFakeRandom = true
      }
      restores.push(() => {
        if (--this.realRandomTests === 0 && this.restoresFakeRandom) {
          this.restoresFakeRandom = false
          vi.useFakeRandom()
        }
      })
    } else if (fakes?.random && !vi.isFakeRandom()) {
      vi.useFakeRandom()
      restores.push(() => vi.useRealRandom())
    }
    if (!fakes?.timers) {
      return
    }
    if (vi.isFakeTimers()) {
      throw new Error(
        `The "fakeTimers" option cannot be used in the test "${test.fullTestName}", because the timers are already fake. Call \`vi.useRealTimers()\` before the test, or remove the option.`,
      )
    }
    const { now, ...timers } = fakes.timers
    vi.useFakeTimers(
      'now' in fakes.timers
        ? {
            ...timers,
            now: isTimeRange(now)
              ? getSeededStartTime(
                  forkVitestRandom(getGlobalsRandom(test, this.config.seed)!, 'vitest:clock'),
                  toTimeRange(now),
                )
              : now,
          }
        : timers,
    )
    restores.push(() => vi.useRealTimers())
  }

  private restoreTestSnapshots(test: Task): void {
    this.restoreSnapshots.get(test)?.()
    this.restoreSnapshots.delete(test)
  }

  async onAfterRetryTask(test: Test, _options: TestTryOptions): Promise<void> {
    if (this.config.experimental.traceTimeline) {
      await finishTraceAttempt(test)
    }
  }

  onAfterTryTask(test: Test): void {
    this.benchInstances.get(test)?.[kFinalize]()
    const {
      assertionCalls,
      expectedAssertionsNumber,
      expectedAssertionsNumberErrorGen,
      isExpectingAssertions,
      isExpectingAssertionsError,
    } = test.context._local
      ? test.context.expect.getState()
      : getOwnState((globalThis as any)[GLOBAL_EXPECT])
    if (expectedAssertionsNumber !== null && assertionCalls !== expectedAssertionsNumber) {
      throw expectedAssertionsNumberErrorGen!()
    }
    if (isExpectingAssertions === true && assertionCalls === 0) {
      throw isExpectingAssertionsError
    }
    if (this.config.expect.requireAssertions && assertionCalls === 0) {
      throw this.assertionsErrors.get(test)
    }
  }

  extendTaskContext(context: TestContext): TestContext {
    // create error during the test initialization so we have a nice stack trace
    if (this.config.expect.requireAssertions) {
      this.assertionsErrors.set(
        context.task,
        new Error('expected any number of assertion, but got none'),
      )
    }
    let _expect: ExpectStatic | undefined
    Object.defineProperty(context, 'expect', {
      get() {
        if (!_expect) {
          _expect = createExpect(context.task)
        }
        return _expect
      },
    })
    Object.defineProperty(context, '_local', {
      get() {
        return _expect != null
      },
    })
    let _bench: Bench | undefined
    const runnerConfig = this.config
    const benchInstances = this.benchInstances
    const moduleRunner = this.moduleRunner
    Object.defineProperty(context, 'bench', {
      get() {
        if (!_bench) {
          _bench = createBench(context.task, runnerConfig, moduleRunner)
          benchInstances.set(context.task, _bench)
        }
        return _bench
      },
    })
    return context
  }

  getImportDurations(): Record<string, ImportDuration> {
    const { limit } = this.config.importDurations
    // skip sorting if limit is 0
    if (limit === 0) {
      return {}
    }

    const entries = [...(this.workerState.moduleExecutionInfo?.entries() || [])]

    // Sort by duration descending and keep top entries
    const sortedEntries = entries.sort(([, a], [, b]) => b.duration - a.duration).slice(0, limit)

    const importDurations: Record<string, ImportDuration> = {}
    for (const [filepath, { duration, selfTime, external, importer }] of sortedEntries) {
      importDurations[normalize(filepath)] = {
        selfTime,
        totalTime: duration,
        external,
        importer,
      }
    }

    return importDurations
  }

  getModuleFetchDuration(): number {
    return this.workerState.durations.fetch
  }

  trace = <T>(name: string, attributes: Record<string, any> | (() => T), cb?: () => T): T => {
    const options: SpanOptions = typeof attributes === 'object' ? { attributes } : {}
    return this._otel.$(`vitest.test.runner.${name}`, options, cb || (attributes as () => T))
  }

  __setTraces(traces: Traces): void {
    this._otel = traces
  }

  static createTaskCollector: typeof createTaskCollector = createTaskCollector
  static getCurrentSuite: typeof getCurrentSuite = getCurrentSuite
  static getCurrentTest: typeof getCurrentTest = getCurrentTest
  /**
   * Returns `true` if `getCurrentTest` returns the correct test in concurrent tests, also after `await`.
   * It is `false` on Node.js 22 and in browser mode.
   */
  static tracksConcurrentTask: typeof tracksCurrentTask = tracksCurrentTask
  static createChainable: typeof createChainable = createChainable
  static getSuiteHooks: typeof getHooks = getHooks
  static getTestFn: typeof getFn = getFn
  static setSuiteHooks: typeof getHooks = getHooks
  static setTestFn: typeof getFn = getFn
  static matchesTags: typeof matchesTags = matchesTags
  static createFileTask: typeof createFileTask = createFileTask
}

function clearModuleMocks(
  config: SerializedConfig,
  keepRealRandom: boolean,
  keepFakeRandom: boolean,
  ownRandom: boolean,
) {
  const {
    clearMocks,
    mockReset,
    restoreMocks,
    unstubEnvs,
    unstubGlobals,
    restoreRandom,
    fakeRandom,
  } = config

  if (restoreMocks) {
    vi.restoreAllMocks()
  }
  if (mockReset) {
    vi.resetAllMocks()
  }
  if (clearMocks) {
    vi.clearAllMocks()
  }

  if (unstubEnvs) {
    vi.unstubAllEnvs()
  }
  if (unstubGlobals) {
    vi.unstubAllGlobals()
  }
  // a concurrent test gets these fakes in `_useTestFakes`, without the other tests
  if (ownRandom) {
    return
  }
  if (restoreRandom && !keepFakeRandom) {
    vi.useRealRandom()
  }
  if (fakeRandom.enableGlobally && !keepRealRandom && !vi.isFakeRandom()) {
    vi.useFakeRandom()
  }
}

// each attempt of a concurrent test starts with the fakes that `restoreRandom` and
// `fakeRandom.enableGlobally` give a test, unless the test has the `fakeRandom` option
function getStartFakeRandom(
  config: SerializedConfig,
  option: boolean | undefined,
): boolean | undefined {
  if (option !== undefined) {
    return option
  }
  if (config.restoreRandom) {
    return false
  }
  return config.fakeRandom.enableGlobally || undefined
}
