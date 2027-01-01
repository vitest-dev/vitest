import type {
  CancelReason,
  RunnerTestFile as File,
  SerializedConfig,
  RunnerTestSuite as Suite,
  RunnerTask as Task,
  RunnerTaskEventPack as TaskEventPack,
  RunnerTaskResultPack as TaskResultPack,
  RunnerTestCase as Test,
  TestAnnotation,
  TestArtifact,
  TestExecutionMethod,
  TestTryOptions,
  VitestTestRunner as VitestRunner,
  WorkerGlobalState,
} from 'vitest'
import type { VitestBrowserClientMocker } from './mocker'
import type { CommandsManager } from './tester-utils'
import { globalChannel, onCancel } from '@vitest/browser/client'
import { basename, resolve } from 'pathe'
import { recordArtifact, TestRunner } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import {
  DecodedMap,
  getOriginalPosition,
  loadDiffConfig,
  loadSnapshotSerializers,
  takeCoverageInsideWorker,
} from 'vitest/internal/browser'
import { limitFileName } from '../../../../utils/src/helpers'
import { createStackString, parseStacktrace } from '../../../../utils/src/source-map'
import { getRepeatRun, getTestName, isSeedReplay } from '../../../../vitest/src/utils/tasks'
import { getUiAPI } from '../ui'
import {
  getBrowserState,
  getBundledEntryUrl,
  getWorkerState,
  importBundledEntry,
  isBundled,
  moduleRunner,
  now,
} from '../utils'
import { rpc } from './rpc'
import { VitestBrowserSnapshotEnvironment } from './snapshot'
import { recordBrowserTraceEntry } from './trace'

interface BrowserRunnerOptions {
  config: SerializedConfig
}

export const browserHashMap: Map<string, string> = new Map()

interface CoverageHandler {
  takeCoverage: () => Promise<unknown>
}

interface BrowserVitestRunner extends VitestRunner {
  sourceMapCache: Map<string, any>
  method: TestExecutionMethod
  setMethod: (method: TestExecutionMethod) => void
}

function createBrowserRunner(
  mocker: VitestBrowserClientMocker,
  state: WorkerGlobalState,
  coverageModule: CoverageHandler,
): { new (options: BrowserRunnerOptions): BrowserVitestRunner } {
  return class BrowserTestRunner extends TestRunner implements VitestRunner {
    public config: SerializedConfig
    public hashMap = browserHashMap
    public sourceMapCache = new Map<string, any>()
    private sourceMapPrefetches = new Map<string, Promise<any>>()
    public method = 'run' as TestExecutionMethod
    private commands: CommandsManager
    // a second cancel stops the run before the tests report their results
    private cancelled = false

    constructor(options: BrowserRunnerOptions) {
      super(options.config)
      this.config = options.config
      this.commands = getBrowserState().commands
      this.viteEnvironment = 'client'
      this._otel = getBrowserState().traces
    }

    setMethod(method: TestExecutionMethod) {
      this.method = method
    }

    getTestFileStackPath = (filepath: string): string => {
      return getBundledEntryUrl(filepath) ?? filepath
    }

    private traces = new Map<string, string[]>()
    private testAttemptIndexMap = new Map<string, TestTryOptions>()

    async onBeforeTryTask(test: Test, options: TestTryOptions) {
      await userEvent.cleanup()
      super.onBeforeTryTask?.(test, options)
      this.testAttemptIndexMap.set(test.id, options)
      const trace = this.config.browser.trace
      const { retry, repeats } = options
      // a run of a smaller input keeps the trace of the failed attempt
      const shouldTrace =
        !options.shrink &&
        trace !== 'off' &&
        !(trace === 'on-all-retries' && retry === 0) &&
        !(trace === 'on-first-retry' && retry !== 1)
      const shouldTraceView = !options.shrink && this.config.browser.traceView.enabled
      if (this.config.browser.ui && this.config.browser.traceView.enabled) {
        getUiAPI(window.parent)?.setIframeTest?.(
          shouldTraceView ? { testId: test.id, retry, repeats } : undefined,
        )
      }
      if (!shouldTraceView && !shouldTrace) {
        getBrowserState().activeTraceTaskIds.delete(test.id)
        getBrowserState().browserTraceAttempts.delete(test.id)
        return
      }
      if (shouldTraceView) {
        getBrowserState().browserTraceAttempts.set(test.id, { retry, repeats, startTime: now() })
      } else {
        getBrowserState().browserTraceAttempts.delete(test.id)
      }
      if (!shouldTrace) {
        getBrowserState().activeTraceTaskIds.delete(test.id)
        return
      }
      getBrowserState().activeTraceTaskIds.add(test.id)
      let title = getTestName(test)
      const { example, repeat } = getRepeatRun(test.result?.repeats, repeats)
      if (retry) {
        const replay = repeat === 0 ? ' (replay of initial run)' : ' (replay)'
        title += isSeedReplay(test, retry) ? replay : ` (retry x${retry})`
      }
      if (example !== undefined) {
        title += ` (example ${example + 1})`
      } else if (repeat) {
        title += ` (repeat x${repeat})`
      }

      const name = getTraceName(test, retry, repeats)
      await this.commands.triggerCommand('__vitest_startChunkTrace', [{ name, title }])
    }

    onAfterRetryTask = async (
      test: Test,
      { retry, repeats }: { retry: number; repeats: number },
    ) => {
      this.testAttemptIndexMap.delete(test.id)
      const hasActiveTraceView = getBrowserState().browserTraceAttempts.has(test.id)
      if (hasActiveTraceView) {
        const status = test.result?.state
        const stack = status === 'fail' ? test.result?.errors?.[0].stack : undefined
        const location = test.location ? { ...test.location, file: test.file.filepath } : undefined
        await recordBrowserTraceEntry(test, {
          name: `vitest:onAfterRetryTask`,
          kind: 'lifecycle',
          ...(status === 'pass' || status === 'fail' ? { status } : {}),
          ...(stack ? { stack } : location ? { location } : {}),
        })
        getBrowserState().browserTraceAttempts.delete(test.id)
      }
      const hasActiveTrace = getBrowserState().activeTraceTaskIds.has(test.id)
      if (!hasActiveTrace) {
        return
      }
      await this.commands.triggerCommand('__vitest_markTrace', [
        {
          name: `onAfterRetryTask [${test.result?.state}]`,
          stack: test.result?.errors?.[0].stack,
        },
      ])
      const name = getTraceName(test, retry, repeats)
      if (!this.traces.has(test.id)) {
        this.traces.set(test.id, [])
      }
      const traces = this.traces.get(test.id)!
      const { tracePath } = (await this.commands.triggerCommand('__vitest_stopChunkTrace', [
        { name },
      ])) as { tracePath: string }
      traces.push(tracePath)
    }

    onAfterRunTask = async (task: Test) => {
      super.onAfterRunTask?.(task)
      const trace = this.config.browser.trace
      const traces = this.traces.get(task.id) || []
      if (traces.length) {
        if (trace === 'retain-on-failure' && task.result?.state === 'pass') {
          await this.commands.triggerCommand('__vitest_deleteTracing', [{ traces }])
        } else {
          await this.commands.triggerCommand('__vitest_annotateTraces', [
            { testId: task.id, traces },
          ])
        }
      }
      if (this.config.bail && !this.cancelled && task.result?.state === 'fail') {
        const previousFailures = await rpc().getCountOfFailedTests(task.id)
        const currentFailures = 1 + previousFailures

        if (currentFailures >= this.config.bail) {
          rpc().cancelCurrentRun('test-failure')
          this.cancel('test-failure')
        }
      }
    }

    onTaskFinished = async (task: Task) => {
      // check custom matcher metadata in JestExtendError
      const lastErrorContext = task.result?.errors?.at(-1)?.__vitest_error_context__
      if (
        this.config.browser.screenshotFailures &&
        !this.testAttemptIndexMap.get(task.id)?.shrink &&
        document.body.clientHeight > 0 &&
        task.result?.state === 'fail' &&
        task.type === 'test' &&
        !(
          lastErrorContext &&
          lastErrorContext.assertionName === 'toMatchScreenshot' &&
          lastErrorContext.meta &&
          'outcome' in lastErrorContext.meta &&
          lastErrorContext.meta.outcome !== 'unstable-screenshot'
        )
      ) {
        const { retry, repeats } = this.testAttemptIndexMap.get(task.id) ?? { retry: 0, repeats: 0 }
        const screenshot = await page
          .screenshot({
            timeout: this.config.browser.providerOptions?.actionTimeout ?? 5_000,
            path: resolve(
              this.config.attachmentsDir,
              'failure-screenshots',
              basename(task.file.filepath),
              limitFileName(
                getFailureScreenshotName(task, this.config.name, retry, repeats),
                '.png',
              ),
            ),
          })
          .catch((err) => {
            console.error('[vitest] Failed to take a screenshot', err)
          })
        if (screenshot) {
          await recordArtifact(task, {
            type: 'vitest:failureScreenshot',
            attachments: [{ contentType: 'image/png', path: screenshot, originalPath: screenshot }],
            retryIndex: retry,
            repeatIndex: repeats,
          } as const)
        }
      }
    }

    cancel = (reason: CancelReason) => {
      this.cancelled = true
      super.cancel?.(reason)
      globalChannel.postMessage({ type: 'cancel', reason })
    }

    onBeforeRunSuite = async (suite: Suite | File) => {
      await Promise.all([
        super.onBeforeRunSuite?.(suite),
        (async () => {
          if (!('filepath' in suite)) {
            return
          }
          // usually resolved already: the request is fired as soon as the
          // file finishes importing, while collection is still running
          const map = await (this.sourceMapPrefetches.get(suite.filepath) ??
            rpc().getBrowserFileSourceMap(suite.filepath))
          this.sourceMapPrefetches.delete(suite.filepath)
          this.sourceMapCache.set(suite.filepath, map)
          // stack traces point to the chunk of the test file
          const chunkUrl = getBundledEntryUrl(suite.filepath)
          if (chunkUrl) {
            this.sourceMapCache.set(chunkUrl, map)
          }
          const snapshotEnvironment = this.config.snapshotOptions.snapshotEnvironment
          if (snapshotEnvironment instanceof VitestBrowserSnapshotEnvironment) {
            snapshotEnvironment.addSourceMap(suite.filepath, map, chunkUrl)
          }
        })(),
      ])
    }

    onAfterRunFiles = async (files: File[]) => {
      super.onAfterRunFiles(files)

      const [coverage] = await Promise.all([coverageModule.takeCoverage(), mocker.invalidate()])

      if (coverage) {
        await rpc().onAfterSuiteRun({
          coverage,
          testFiles: files.map((file) => file.name),
          environment: 'client',
          projectName: this.config.name,
        })
      }
    }

    onCollectStart = (file: File) => {
      super.onCollectStart(file)
      return rpc().onQueued(this.method, file)
    }

    onCollected = async (files: File[]): Promise<unknown> => {
      files.forEach((file) => {
        file.prepareDuration = state.durations.prepare
        file.environmentLoad = state.durations.environment
        // should be collected only for a single test file in a batch
        state.durations.prepare = 0
        state.durations.environment = 0
      })

      if (this.config.includeTaskLocation) {
        try {
          await updateTestFilesLocations(files, this.sourceMapCache)
        } catch {}
      }
      return rpc().onCollected(this.method, files)
    }

    onTestAnnotate = (test: Test, annotation: TestAnnotation): Promise<TestAnnotation> => {
      const artifact: TestArtifact = {
        type: 'vitest:annotation',
        annotation,
        location: annotation.location,
      }

      return this.onTestArtifactRecord(test, artifact).then(({ annotation }) => annotation)
    }

    onTestArtifactRecord = <Artifact extends TestArtifact>(
      test: Test,
      artifact: Artifact,
    ): Promise<Artifact> => {
      if (artifact.location) {
        // the file should be the test file
        // tests from other files are not supported
        const map = this.sourceMapCache.get(artifact.location.file)

        if (!map) {
          return rpc().onTaskArtifactRecord(test.id, artifact)
        }

        const traceMap = new DecodedMap(map as any, artifact.location.file)
        const position = getOriginalPosition(traceMap, artifact.location)

        if (position) {
          const { source, column, line } = position
          const file = source || artifact.location.file
          artifact.location = {
            line,
            column: column + 1,
            // if the file path is on windows, we need to remove the starting slash
            file: /\/\w:\//.test(file) ? file.slice(1) : file,
          }

          if (artifact.type === 'vitest:annotation') {
            artifact.annotation.location = artifact.location
          }
        }
      }

      return rpc().onTaskArtifactRecord(test.id, artifact)
    }

    onTaskUpdate = (task: TaskResultPack[], events: TaskEventPack[]): Promise<void> => {
      return rpc().onTaskUpdate(this.method, task, events)
    }

    importFile = async (filepath: string, mode: 'collect' | 'setup') => {
      let hash = this.hashMap.get(filepath)

      // if the mode is setup, we need to re-evaluate the setup file on each test run
      if (mode === 'setup' || !hash) {
        hash = Date.now().toString()
        this.hashMap.set(filepath, hash)
      }

      // on Windows we need the unit to resolve the test file
      const prefix = `/${/^\w:/.test(filepath) ? '@fs/' : ''}`
      const query = `browserv=${hash}`
      const importpath = `${prefix}${filepath}?${query}`.replace(/\/+/g, '/')
      // start tracing before the test file is imported
      const trace = this.config.browser.trace
      if (mode === 'collect' && (trace === 'on' || trace === 'retain-on-failure')) {
        await this.commands.triggerCommand('__vitest_startTracing', [])
      }
      // static imports don't wait for mocks queued by a setup file
      await mocker.prepare()
      try {
        if (isBundled()) {
          await importBundledEntry(filepath, query)
        } else {
          await import(/* @vite-ignore */ importpath)
        }
      } catch (err) {
        throw new Error(`Failed to import test file ${filepath}`, { cause: err })
      }

      if (mode === 'collect' && !this.sourceMapPrefetches.has(filepath)) {
        // the file is transformed now, so the server can hand out its map;
        // request it early so onBeforeRunSuite doesn't have to wait
        this.sourceMapPrefetches.set(
          filepath,
          rpc()
            .getBrowserFileSourceMap(filepath)
            .catch(() => undefined),
        )
      }
    }

    trace = <T>(name: string, attributes: Record<string, any> | (() => T), cb?: () => T): T => {
      const options: import('@opentelemetry/api').SpanOptions =
        typeof attributes === 'object' ? { attributes } : {}
      return this._otel.$(`vitest.test.runner.${name}`, options, cb || (attributes as () => T))
    }
  }
}

let cachedRunner: BrowserVitestRunner | null = null

export function getBrowserRunner(): BrowserVitestRunner | null {
  return cachedRunner
}

export async function initiateRunner(
  state: WorkerGlobalState,
  mocker: VitestBrowserClientMocker,
  config: SerializedConfig,
): Promise<BrowserVitestRunner> {
  if (cachedRunner) {
    return cachedRunner
  }
  const BrowserRunner = createBrowserRunner(mocker, state, {
    takeCoverage: () => takeCoverageInsideWorker(config.coverage, moduleRunner),
  })
  if (!config.snapshotOptions.snapshotEnvironment) {
    config.snapshotOptions.snapshotEnvironment = new VitestBrowserSnapshotEnvironment()
  }
  const runner = new BrowserRunner({
    config,
  })
  cachedRunner = runner

  onCancel((reason) => {
    runner.cancel?.(reason)
  })

  const [diffOptions] = await Promise.all([
    loadDiffConfig(config, moduleRunner),
    loadSnapshotSerializers(config, moduleRunner),
  ])
  runner.config._diffOptions = diffOptions
  getWorkerState().onFilterStackTrace = (stack: string) => {
    const stacks = parseStacktrace(stack, {
      getSourceMap(file) {
        return runner.sourceMapCache.get(file)
      },
    })
    return createStackString(stacks)
  }
  return runner
}

async function getTraceMap(file: string, sourceMaps: Map<string, any>) {
  const result =
    sourceMaps.get(file) ||
    (await rpc()
      .getBrowserFileSourceMap(file)
      .then((map) => {
        sourceMaps.set(file, map)
        return map
      }))
  if (!result) {
    return null
  }
  return new DecodedMap(result, file)
}

async function updateTestFilesLocations(files: File[], sourceMaps: Map<string, any>) {
  const promises = files.map(async (file) => {
    const traceMap = await getTraceMap(file.filepath, sourceMaps)
    if (!traceMap) {
      return null
    }
    const updateLocation = (task: Task) => {
      if (task.location) {
        const position = getOriginalPosition(traceMap, task.location)
        if (position) {
          const { line, column } = position
          task.location = { line, column: task.each ? column : column + 1 }
        }
      }
      if ('tasks' in task) {
        task.tasks.forEach(updateLocation)
      }
    }
    file.tasks.forEach(updateLocation)
    return null
  })

  await Promise.all(promises)
}

// the browser instances run the same test at the same time, so each one needs its own file
function getFailureScreenshotName(
  test: Test,
  projectName: string | undefined,
  retry: number,
  repeats: number,
) {
  const name = `${projectName ? `${projectName}-` : ''}${test.fullTestName}`.replace(/\W/g, '-')
  const maxRetries = typeof test.retry === 'number' ? test.retry : (test.retry?.count ?? 0)
  // add '<name>-<repeat>-<retry>' suffix only when test enables retry or repeat
  if (!maxRetries && !test.repeats) {
    return name
  }
  return `${name}-${repeats}-${retry}`
}

function getTraceName(task: Task, retryCount: number, repeatsCount: number) {
  const name = getTestName(task, '-').replace(/[^a-z0-9]/gi, '-')
  return `${name}-${repeatsCount}-${retryCount}`
}
