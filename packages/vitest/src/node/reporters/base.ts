import type { ParsedStack, SerializedError } from '@vitest/utils'
import type {
  File,
  Task,
  TaskResultAttempt,
  Test,
  TestAnnotation,
  TestBenchmark,
  TestBenchmarkTask,
} from '../../runtime/runner/types'
import type { AsyncLeak, SeedDetail, UserConsoleLog } from '../../types/general'
import type { Vitest } from '../core'
import type { TestSpecification } from '../test-specification'
import type { Reporter, TestRunEndReason } from '../types/reporter'
import type { ErrorGroup } from './renderers/failures'
import type {
  TestCase,
  TestCollection,
  TestModule,
  TestModuleState,
  TestResult,
  TestSuite,
  TestSuiteState,
} from './reported-tasks'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { toArray } from '@vitest/utils/helpers'
import { parseStacktrace } from '@vitest/utils/source-map'
import { relative } from 'pathe'
import c from 'tinyrainbow'
import { groupBy } from '../../utils/base'
import { isCI, isTTY } from '../../utils/env'
import {
  formatErrorAttempts,
  getSuites,
  getTestName,
  getTests,
  hasFailed,
  hasFailedSnapshot,
} from '../../utils/tasks'
import { generateCodeFrame, printStack } from '../printError'
import {
  estimateModuleEvaluationSaving,
  getEnvironmentDiagnostics,
  getImportDiagnostics,
  getTransformDiagnostics,
  isSavingWorthHinting,
} from './diagnostics'
import { computeDurationBreakdown, formatDurationBreakdown } from './durationBreakdown'
import {
  BENCH_TABLE_HEAD,
  computeBenchColumnWidths,
  padBenchRow,
  renderBenchmarkRow,
} from './renderers/benchmark-table'
import { getShownAnnotations, getShownError, groupTaskErrors } from './renderers/failures'
import { F_CHECK, F_DOWN_RIGHT, F_POINTER } from './renderers/figures'
import {
  formatSeedWarning,
  getExampleDetails,
  getReplaySeed,
  getSearchDuration,
  getSeedDetails,
  indentSeedDetail,
  renderTapeSummary,
} from './renderers/seeds'
import { formatTraceTimeline } from './renderers/trace-timeline'
import {
  divider,
  errorBanner,
  formatProjectName,
  formatTime,
  formatTimeString,
  getStateString,
  getStateSymbol,
  noun,
  padSummaryTitle,
  renderSnapshotSummary,
  separator,
  taskFail,
  withLabel,
} from './renderers/utils'

const BADGE_PADDING = '       '

export interface BaseOptions {
  isTTY?: boolean
  silent?: boolean | 'passed-only'
}

export abstract class BaseReporter implements Reporter {
  start = 0
  end = 0
  watchFilters?: string[]
  failedUnwatchedFiles: TestModule[] = []
  isTTY: boolean
  ctx: Vitest = undefined!
  renderSucceed = false

  protected verbose = false
  protected silent?: boolean | 'passed-only'

  private _filesInWatchMode = new Map<string, number>()
  private _timeStart = formatTimeString(new Date())
  private _perProjectBenchmarks = new Map<string, Map<string, TestBenchmarkTask>>()
  private _printedSuites = new Set<string>()
  private _runsTests = false

  constructor(options: BaseOptions = {}) {
    this.isTTY = options.isTTY ?? isTTY
    this.silent = options.silent
  }

  onInit(ctx: Vitest): void {
    this.ctx = ctx
    this.silent ??= this.ctx.config.silent

    this.ctx.logger.printBanner()
    // a run that the process exits during prints no summary, so print its seed to repeat it
    this.ctx.logger.onTerminalCleanup(() => {
      if (this._runsTests) {
        this._runsTests = false
        this.log()
        this.printSeedSummary()
      }
    })
  }

  log(...messages: any): void {
    this.ctx.logger.log(...messages)
  }

  error(...messages: any): void {
    this.ctx.logger.error(...messages)
  }

  relative(path: string): string {
    return relative(this.ctx.config.root, path)
  }

  onTestRunStart(_specifications: ReadonlyArray<TestSpecification>): void {
    this._runsTests = true
    this.start = performance.now()
    this._timeStart = formatTimeString(new Date())
    this._perProjectBenchmarks.clear()
  }

  onTestRunEnd(
    testModules: ReadonlyArray<TestModule>,
    unhandledErrors: ReadonlyArray<SerializedError>,
    _reason: TestRunEndReason,
  ): void {
    this._runsTests = false
    const files = testModules.map((testModule) => testModule.task)
    const errors = [...unhandledErrors]

    this.end = performance.now()
    const unmatchedNamePattern = this.ctx._unmatchedNamePattern
    if (files.length || errors.length) {
      this.printPerProjectBenchmarks()
      this.reportSummary(files, errors)
    } else if (!unmatchedNamePattern) {
      this.ctx.logger.printNoTestFound(this.ctx.filenamePattern)
    }
    if (unmatchedNamePattern) {
      this.ctx.logger.printUnmatchedNamePattern(unmatchedNamePattern)
    }
  }

  onTestCaseResult(testCase: TestCase): void {
    if (testCase.result().state === 'failed') {
      this.logFailedTask(testCase.task)
    }
  }

  onTestCaseBenchmark(testCase: TestCase, benchmark: TestBenchmark): void {
    const projectName = testCase.project.name || ''
    for (const task of benchmark.tasks) {
      if (!task.perProject) {
        continue
      }
      const benchKey = `${testCase.module.relativeModuleId} > ${testCase.fullName} > ${task.name}`
      let projectMap = this._perProjectBenchmarks.get(benchKey)
      if (!projectMap) {
        projectMap = new Map()
        this._perProjectBenchmarks.set(benchKey, projectMap)
      }
      projectMap.set(projectName, task)
    }
  }

  onTestSuiteResult(testSuite: TestSuite): void {
    if (testSuite.state() === 'failed') {
      this.logFailedTask(testSuite.task)
    }
  }

  onTestModuleEnd(testModule: TestModule): void {
    if (testModule.state() === 'failed') {
      this.logFailedTask(testModule.task)
    }

    this.printTestModule(testModule)
  }

  protected logFailedTask(task: Task): void {
    if (this.silent === 'passed-only') {
      for (const log of task.logs || []) {
        this.onUserConsoleLog(log, 'failed')
      }
    }
  }

  protected printTestModule(testModule: TestModule): void {
    const moduleState = testModule.state()
    if (moduleState === 'queued' || moduleState === 'pending') {
      return
    }

    this._printedSuites.clear()

    let testsCount = 0
    let failedCount = 0
    let skippedCount = 0
    let todoCount = 0

    // delaying logs to calculate the test stats first
    // which minimizes the amount of for loops
    const logs: string[] = []
    const originalLog = this.log.bind(this)
    this.log = (msg: string) => logs.push(msg)

    const visit = (suiteState: TestSuiteState, children: TestCollection) => {
      for (const child of children) {
        if (child.type === 'suite') {
          const suiteState = child.state()

          // Skipped suites are hidden when --hideSkippedTests, print otherwise
          if (
            !this.ctx.config.hideSkippedTests ||
            suiteState !== 'skipped' ||
            child.task.mode === 'todo'
          ) {
            this.printTestSuite(child)
          }

          visit(suiteState, child.children)
        } else {
          const testResult = child.result()

          testsCount++
          if (testResult.state === 'failed') {
            failedCount++
          } else if (testResult.state === 'skipped') {
            if (child.options.mode === 'todo') {
              todoCount++
            } else {
              skippedCount++
            }
          }

          if (
            this.ctx.config.hideSkippedTests &&
            suiteState === 'skipped' &&
            child.options.mode !== 'todo'
          ) {
            // Skipped suites are hidden when --hideSkippedTests
            continue
          }

          this.printTestCase(moduleState, child)
        }
      }
    }

    try {
      visit(moduleState, testModule.children)
    } finally {
      this.log = originalLog
    }

    this.log(
      this.getModuleLog(testModule, {
        tests: testsCount,
        failed: failedCount,
        skipped: skippedCount,
        todo: todoCount,
      }),
    )
    logs.forEach((log) => this.log(log))
  }

  protected printTestCase(moduleState: TestModuleState, test: TestCase): void {
    const testResult = test.result()

    const { duration = 0 } = test.diagnostic() || {}
    const padding = this.getTestIndentation(test.task)
    const suffix = this.getTestCaseSuffix(test)
    const benchmarks = test.benchmarks()
    // perProject tasks still appear in the inline table — they're additionally
    // aggregated in the cross-project section at the end of the run
    const inlineBenchmarks: TestBenchmark[] = benchmarks.filter((b) => b.tasks.length > 0)

    if (testResult.state === 'failed') {
      this.printAncestorSuites(test)
      this.log(c.red(` ${padding}${taskFail} ${this.getTestName(test.task, separator)}`) + suffix)
    }

    // also print slow tests
    else if (duration > this.ctx.config.slowTestThreshold) {
      this.printAncestorSuites(test)
      this.log(
        ` ${padding}${c.yellow(c.dim(F_CHECK))} ${this.getTestName(test.task, separator)}${suffix}`,
      )
    } else if (
      this.ctx.config.hideSkippedTests &&
      testResult.state === 'skipped' &&
      test.options.mode !== 'todo'
    ) {
      // Skipped tests are hidden when --hideSkippedTests
    } else if (this.renderSucceed || moduleState === 'failed' || inlineBenchmarks.length) {
      this.printAncestorSuites(test)
      this.log(
        ` ${padding}${this.getStateSymbol(test)} ${this.getTestName(test.task, separator)}${suffix}`,
      )
    }

    if (inlineBenchmarks.length > 0) {
      this.printBenchmarkTable(inlineBenchmarks, padding)
    }
  }

  private getModuleLog(
    testModule: TestModule,
    counts: {
      tests: number
      failed: number
      skipped: number
      todo: number
    },
  ): string {
    let state = c.dim(`${counts.tests} test${counts.tests > 1 ? 's' : ''}`)

    if (counts.failed) {
      state += c.dim(' | ') + c.red(`${counts.failed} failed`)
    }

    if (counts.skipped) {
      state += c.dim(' | ') + c.yellow(`${counts.skipped} skipped`)
    }

    if (counts.todo) {
      state += c.dim(' | ') + c.gray(`${counts.todo} todo`)
    }

    let suffix = c.dim('(') + state + c.dim(')') + this.getDurationPrefix(testModule.task)

    const diagnostic = testModule.diagnostic()
    if (diagnostic.heap != null) {
      suffix += c.magenta(` ${Math.floor(diagnostic.heap / 1024 / 1024)} MB heap used`)
    }

    const title = this.getEntityPrefix(testModule)

    return ` ${title} ${testModule.task.name} ${suffix}`
  }

  protected printTestSuite(testSuite: TestSuite): void {
    if (!this.renderSucceed) {
      return
    }

    this.printSuiteEntry(testSuite)
  }

  private printSuiteEntry(testSuite: TestSuite): void {
    if (this._printedSuites.has(testSuite.id)) {
      return
    }
    this._printedSuites.add(testSuite.id)

    const indentation = '  '.repeat(getIndentation(testSuite.task))
    const tests = Array.from(testSuite.children.allTests())
    const state = this.getStateSymbol(testSuite)

    this.log(` ${indentation}${state} ${testSuite.name} ${c.dim(`(${tests.length})`)}`)
  }

  // When a test line is emitted while renderSucceed is off (e.g. slow tests
  // or inline benchmarks in CI), its parent describe suites were never printed
  // by the outer visitor. Walk up and print any that are still missing so the
  // nesting matches what the TTY output would show.
  private printAncestorSuites(test: TestCase): void {
    if (this.renderSucceed) {
      return
    }

    const suites: TestSuite[] = []
    let parent = test.parent
    while (parent.type === 'suite' && !this._printedSuites.has(parent.id)) {
      suites.push(parent)
      parent = parent.parent
    }

    for (let i = suites.length - 1; i >= 0; i--) {
      this.printSuiteEntry(suites[i])
    }
  }

  protected getTestName(test: Task, _separator?: string): string {
    return test.name
  }

  protected getFullName(test: Task, separator?: string): string {
    if (test === test.file) {
      return test.name
    }

    let name = test.file.name
    if (test.location) {
      name += c.dim(`:${test.location.line}`)
    }
    name += separator
    name += getTestName(test, separator)
    return name
  }

  protected getTestIndentation(test: Task): string {
    return '  '.repeat(getIndentation(test))
  }

  protected printAnnotations(
    test: TestCase,
    console: 'log' | 'error',
    padding = 0,
    annotations: ReadonlyArray<TestAnnotation> = test.annotations(),
  ): void {
    if (!annotations.length) {
      return
    }

    const PADDING = ' '.repeat(padding)

    const groupedAnnotations: Record<string, TestAnnotation[]> = {}

    annotations.forEach((annotation) => {
      const { location, type } = annotation
      let group: string
      if (location) {
        const file = relative(test.project.config.root, location.file)
        group = `${c.gray(`${file}:${location.line}:${location.column}`)} ${c.bold(type)}`
      } else {
        group = c.bold(type)
      }

      groupedAnnotations[group] ??= []
      groupedAnnotations[group].push(annotation)
    })

    for (const group in groupedAnnotations) {
      this[console](`${PADDING}${c.blue(F_POINTER)} ${group}`)
      groupedAnnotations[group].forEach(({ message }) => {
        this[console](`${PADDING}  ${c.blue(F_DOWN_RIGHT)} ${message}`)
      })
    }
  }

  protected getEntityPrefix(entity: TestCase | TestModule | TestSuite): string {
    let title = this.getStateSymbol(entity)

    if (entity.project.name) {
      title += ` ${formatProjectName(entity.project, '')}`
    }

    if (entity.meta().typecheck) {
      title += ` ${c.bgBlue(c.bold(' TS '))}`
    }

    const label = this.ctx.state.blobs && entity.task.file.meta.__vitest_label__
    if (label) {
      title += ` ${c.bgCyan(c.bold(` ${label} `))}`
    }

    return title
  }

  protected getTestCaseSuffix(testCase: TestCase): string {
    const { heap, retryCount, repeatCount } = testCase.diagnostic() || {}
    const testResult = testCase.result()
    let suffix = this.getDurationPrefix(testCase.task)

    if (retryCount != null && retryCount > 0) {
      suffix += c.yellow(` (retry x${retryCount})`)
    }

    if (repeatCount != null && repeatCount > 0) {
      suffix += c.yellow(` (repeat x${repeatCount})`)
    }

    const searchDuration = getSearchDuration(testCase.task)
    if (searchDuration) {
      suffix += c.yellow(` (search ${formatTime(searchDuration)})`)
    }

    if (heap != null) {
      suffix += c.magenta(` ${Math.floor(heap / 1024 / 1024)} MB heap used`)
    }

    if (testResult.state === 'skipped' && testResult.note) {
      suffix += c.dim(c.gray(` [${testResult.note}]`))
    }

    return suffix
  }

  protected getStateSymbol(test: TestCase | TestModule | TestSuite): string {
    return getStateSymbol(test.task)
  }

  private getDurationPrefix(task: Task): string {
    const duration = task.result?.duration && Math.round(task.result?.duration)
    if (duration == null) {
      return ''
    }

    const color = duration > this.ctx.config.slowTestThreshold ? c.yellow : c.green

    return color(` ${duration}${c.dim('ms')}`)
  }

  onWatcherStart(
    files: File[] = this.ctx.state.getFiles(),
    errors: unknown[] = this.ctx.state.getUnhandledErrors(),
  ): void {
    const failed = errors.length > 0 || hasFailed(files)

    if (failed) {
      this.log(withLabel('red', 'FAIL', 'Tests failed. Watching for file changes...'))
    } else if (this.ctx.isCancelling) {
      this.log(withLabel('red', 'CANCELLED', 'Test run cancelled. Watching for file changes...'))
    } else {
      this.log(withLabel('green', 'PASS', 'Waiting for file changes...'))
    }

    const hints = [c.dim('press ') + c.bold('h') + c.dim(' to show help')]

    if (hasFailedSnapshot(files)) {
      hints.unshift(c.dim('press ') + c.bold(c.yellow('u')) + c.dim(' to update snapshot'))
      hints.unshift(c.dim('press ') + c.bold(c.yellow('i')) + c.dim(' to review snapshot fails'))
    } else {
      hints.push(c.dim('press ') + c.bold('q') + c.dim(' to quit'))
    }

    this.log(BADGE_PADDING + hints.join(c.dim(', ')))
  }

  onWatcherRerun(files: string[], trigger?: string): void {
    this.watchFilters = files
    this.failedUnwatchedFiles = this.ctx.state
      .getTestModules()
      .filter(
        (testModule) =>
          !files.includes(testModule.task.filepath) && testModule.state() === 'failed',
      )

    // Update re-run count for each file
    files.forEach((filepath) => {
      let reruns = this._filesInWatchMode.get(filepath) ?? 0
      this._filesInWatchMode.set(filepath, ++reruns)
    })

    let banner = trigger ? c.dim(`${this.relative(trigger)} `) : ''

    if (files.length === 1) {
      const rerun = this._filesInWatchMode.get(files[0]) ?? 1
      banner += c.blue(`x${rerun} `)
    }

    this.ctx.logger.clearFullScreen()
    this.log(withLabel('blue', 'RERUN', banner))

    if (this.ctx.configOverride.project) {
      this.log(
        BADGE_PADDING +
          c.dim(' Project name: ') +
          c.blue(toArray(this.ctx.configOverride.project).join(', ')),
      )
    }

    if (this.ctx.filenamePattern) {
      this.log(
        BADGE_PADDING + c.dim(' Filename pattern: ') + c.blue(this.ctx.filenamePattern.join(', ')),
      )
    }

    if (this.ctx.configOverride.testNamePattern) {
      this.log(
        BADGE_PADDING +
          c.dim(' Test name pattern: ') +
          c.blue(String(this.ctx.configOverride.testNamePattern)),
      )
    }

    this.log('')

    for (const testModule of this.failedUnwatchedFiles) {
      this.printTestModule(testModule)
    }
  }

  onUserConsoleLog(log: UserConsoleLog, taskState?: TestResult['state']): void {
    if (!this.shouldLog(log, taskState)) {
      return
    }

    const output =
      log.type === 'stdout' ? this.ctx.logger.outputStream : this.ctx.logger.errorStream

    const write = (msg: string) => (output as any).write(msg)

    let headerText = 'unknown test'
    const task = log.taskId ? this.ctx.state.idMap.get(log.taskId) : undefined

    if (task) {
      headerText = this.getFullName(task, separator)
    } else if (log.taskId && log.taskId !== '__vitest__unknown_test__') {
      headerText = log.taskId
    }

    write(c.gray(log.type + c.dim(` | ${headerText}\n`)) + log.content)

    if (log.origin) {
      // browser logs don't have an extra end of line at the end like Node.js does
      if (log.browser) {
        write('\n')
      }

      const project = task
        ? this.ctx.getProjectByName(task.file.projectName || '')
        : this.ctx.getRootProject()

      const stack = log.browser
        ? project.browser?.parseStacktrace(log.origin) || []
        : parseStacktrace(log.origin)

      const highlight = task && stack.find((i) => i.file === task.file.filepath)

      for (const frame of stack) {
        const color = frame === highlight ? c.cyan : c.gray
        const path = relative(project.config.root, frame.file)

        const positions = [frame.method, `${path}:${c.dim(`${frame.line}:${frame.column}`)}`]
          .filter(Boolean)
          .join(' ')

        write(color(` ${c.dim(F_POINTER)} ${positions}\n`))
      }
    }

    write('\n')
  }

  onTestRemoved(trigger?: string): void {
    this.log(
      c.yellow('Test removed...') + (trigger ? c.dim(` [ ${this.relative(trigger)} ]\n`) : ''),
    )
  }

  shouldLog(log: UserConsoleLog, taskState?: TestResult['state']): boolean {
    if (this.silent === true) {
      return false
    }

    if (this.silent === 'passed-only' && taskState !== 'failed') {
      return false
    }

    if (this.ctx.config.onConsoleLog) {
      const task = log.taskId ? this.ctx.state.idMap.get(log.taskId) : undefined
      const entity = task && this.ctx.state.getReportedEntity(task)
      const shouldLog = this.ctx.config.onConsoleLog(log.content, log.type, entity)
      if (shouldLog === false) {
        return false
      }
    }
    return true
  }

  onServerRestart(reason?: string): void {
    this.log(
      c.bold(
        c.magenta(
          reason === 'config' ? '\nRestarting due to config changes...' : '\nRestarting Vitest...',
        ),
      ),
    )
  }

  reportSummary(files: File[], errors: unknown[]): void {
    this.printErrorsSummary(files, errors)

    const leakCount = this.printLeaksSummary()

    this.reportTestSummary(files, errors, leakCount)
  }

  private printSourceFilterSummary(): void {
    const result = this.ctx._sourceFilterResult
    const related = this.ctx.config.related
    if (!result || !related) {
      return
    }

    const sources =
      related.length === 1 && !this.ctx.config.changed
        ? relative(this.ctx.config.root, related[0])
        : `${related.length} ${this.ctx.config.changed ? 'changed ' : ''}${noun(related.length, 'file', 'files')}`
    const failed = result.failed ? `, ${result.failed} previously failed` : ''

    this.log(
      padSummaryTitle('Affected'),
      `${result.affected} of ${result.total} test files`,
      c.dim(`(related to ${sources}${failed})`),
    )
  }

  private printLastFailedSummary(): void {
    const result = this.ctx._failedFilterResult
    if (!result) {
      return
    }
    const files = `${result.selected} of ${result.total} test files`
    const otherSeeds = result.otherSeeds.map(
      ([seed, count]) => `${count} failed with --seed ${seed}`,
    )
    this.log(
      padSummaryTitle('Last Failed'),
      otherSeeds.length ? `${files} ${c.dim(`(${otherSeeds.join(', ')})`)}` : files,
    )
  }

  private printSeedSummary(): void {
    const blobs = this.ctx.state.blobs?.runs
    const seeds = new Set(blobs ? blobs.map(({ seed }) => seed) : [this.ctx.getSeed()])
    if (!blobs || seeds.size === 1) {
      this.log(padSummaryTitle('Seed'), [...seeds][0])
      return
    }
    blobs.forEach(({ file, seed }, index) => {
      this.log(padSummaryTitle(index === 0 ? 'Seed' : ''), seed, c.dim(`(${file})`))
    })
  }

  private printModuleCacheSummary(): void {
    const { read, transformed, createdCachePath } = this.ctx.cache._modules.getRunStats()
    const counts: string[] = []
    if (read) {
      counts.push(c.green(`${read} from disk`))
    }
    if (transformed) {
      counts.push(c.yellow(`${transformed} transformed`))
    }
    if (!counts.length) {
      return
    }
    const saved = createdCachePath
      ? c.dim(` · saved to ${relative(this.ctx.config.root, createdCachePath)}`)
      : ''
    this.log(padSummaryTitle('Cache'), counts.join(c.dim(', ')) + saved)
  }

  reportTestSummary(files: File[], errors: unknown[], leakCount: number): void {
    this.log()

    const affectedFiles = [...this.failedUnwatchedFiles.map((m) => m.task), ...files]
    const tests = getTests(affectedFiles)

    const snapshotOutput = renderSnapshotSummary(this.ctx.config.root, this.ctx.snapshot.summary)

    for (const [index, snapshot] of snapshotOutput.entries()) {
      const title = index === 0 ? 'Snapshots' : ''
      this.log(`${padSummaryTitle(title)} ${snapshot}`)
    }

    if (snapshotOutput.length > 1) {
      this.log()
    }

    this.log(padSummaryTitle('Test Files'), getStateString(affectedFiles))
    this.printSourceFilterSummary()
    this.printLastFailedSummary()
    this.log(padSummaryTitle('Tests'), getStateString(tests))

    if (this.ctx.projects.some((c) => c.config.typecheck.enabled)) {
      const failed = tests.filter((t) => t.meta?.typecheck && t.result?.errors?.length)

      this.log(
        padSummaryTitle('Type Errors'),
        failed.length ? c.bold(c.red(`${failed.length} failed`)) : c.dim('no errors'),
      )
    }

    if (errors.length) {
      this.log(
        padSummaryTitle('Errors'),
        c.bold(c.red(`${errors.length} error${errors.length > 1 ? 's' : ''}`)),
      )
    }

    if (leakCount) {
      this.log(
        padSummaryTitle('Leaks'),
        c.bold(c.red(`${leakCount} leak${leakCount > 1 ? 's' : ''}`)),
      )
    }

    this.printSeedSummary()
    for (const [index, line] of renderTapeSummary(this.ctx, tests).entries()) {
      this.log(padSummaryTitle(index === 0 ? 'Tapes' : ''), line)
    }
    this.printModuleCacheSummary()
    this.log(padSummaryTitle('Start at'), this._timeStart)

    const collectTime = sum(files, (file) => file.collectDuration)
    const testsTime = sum(files, (file) => file.result?.duration)
    const setupTime = sum(files, (file) => file.setupDuration)

    if (this.watchFilters) {
      this.log(padSummaryTitle('Duration'), formatTime(collectTime + testsTime + setupTime))
    } else {
      const blobs = this.ctx.state.blobs

      // Execution time is either sum of all runs of `--merge-reports` or the current run's time
      const executionTime = blobs?.executionTimes
        ? sum(blobs.executionTimes, (time) => time)
        : this.end - this.start

      const breakdown = computeDurationBreakdown({
        files,
        typecheckTime: sum(this.ctx.projects, (project) => project.typechecker?.getResult().time),
      })

      // percentages are relative to the sum of all tracked phases: phases run
      // in parallel workers, so their sum is not comparable to the wall time
      const timers = breakdown.total > 0 ? formatDurationBreakdown(breakdown) : ''
      this.log(
        padSummaryTitle('Duration'),
        formatTime(executionTime) + (timers ? c.dim(` (${timers})`) : ''),
      )

      if (blobs?.executionTimes) {
        this.log(
          padSummaryTitle('Per blob') +
            blobs.executionTimes.map((time) => ` ${formatTime(time)}`).join(''),
        )
      }
    }

    this.reportImportDurations()

    // at most one hint per family: the environment hint is the most specific,
    // the import hint explains the same `isolate` remedy through module data,
    // and the transform hint (a cache, helping the *next* run) only speaks up
    // when neither applies. The pre-parse hint goes first because the timings of
    // files that did not need to run would skew the others
    const hinted =
      this.reportPreParseDiagnostic(files) ||
      this.reportEnvironmentDiagnostic(files) ||
      this.reportImportDiagnostic(files) ||
      this.reportTransformDiagnostic(files)
    if (!hinted) {
      this.reportIsolateDiagnostic(files)
    }

    this.log()
  }

  /**
   * Surfaces test files that were executed only to find out that `.only`, `-t`
   * or `--tags-filter` doesn't match any of their tests.
   */
  private reportPreParseDiagnostic(files: File[]): boolean {
    const { config, state } = this.ctx
    if (
      // `preParse` applies only to the initial run in watch mode
      this.watchFilters ||
      state.blobs ||
      config.preParse ||
      config.providedOptions.preParse ||
      !config.experimental.diagnostics.preParse
    ) {
      return false
    }

    const hasOnly = config.allowOnly && files.some((file) => file.containsOnly)
    const filters: string[] = []
    if (hasOnly) {
      filters.push('.only')
    }
    if (config.testNamePattern) {
      filters.push('-t')
    }
    if (config.tagsFilter?.length) {
      filters.push('--tags-filter')
    }
    if (!filters.length) {
      return false
    }

    // `.only` affects just its own file without `preParse`, so other files run their tests
    const avoidableFiles = files.filter(
      (file) => file.mode === 'skip' || (hasOnly && !file.containsOnly),
    )
    const parallelism = Math.max(1, Math.min(files.length, config.maxWorkers))
    const estimatedSaving = sum(avoidableFiles, trackedFileTime) / parallelism
    if (!isSavingWorthHinting(estimatedSaving, this.end - this.start)) {
      return false
    }

    this.log()
    this.log(
      padSummaryTitle('Pre-parse'),
      c.yellow(`${avoidableFiles.length} of ${files.length} test files`) +
        c.dim(` have no tests matching ${filters.join(' and ')}`),
    )
    this.log(
      padSummaryTitle(''),
      c.dim(`~${formatTime(estimatedSaving)} faster with `) +
        c.yellow('--preParse') +
        c.dim(' — skips these files without running them'),
    )
    this.log(padSummaryTitle(''), c.dim('learn more: https://vitest.dev/config/preparse'))

    return true
  }

  /**
   * Surfaces the cost of re-creating a DOM environment for every test file:
   * with an isolating pool, `jsdom`/`happy-dom` are imported and set up once
   * per file. When that repeated setup dominates the run, hint that a `vm`
   * pool sets the environment up once per worker while keeping per-file
   * isolation, and that `isolate: false` shares it across files.
   */
  private reportEnvironmentDiagnostic(files: File[]): boolean {
    // merged blob reports replay durations of past runs: no environments were
    // created by this process
    if (
      this.ctx.config.watch ||
      this.ctx.state.blobs ||
      !this.ctx.config.experimental.diagnostics.environment
    ) {
      return false
    }

    const executionTime = this.end - this.start
    const maxWorkers = this.ctx.config.maxWorkers
    const isFilteredRun = Boolean(
      this.ctx.filenamePattern?.length ||
      this.ctx._sourceFilterResult ||
      this.ctx._failedFilterResult ||
      this.ctx.config.shard ||
      this.ctx.config.testNamePattern ||
      this.ctx.config.tagsFilter?.length ||
      (this.ctx.config.allowOnly && files.some((file) => file.containsOnly)),
    )
    const inputs = this.ctx.projects
      .filter((project) => project.config.experimental.diagnostics.environment)
      .map((project) => {
        const projectFiles = files.filter((file) => (file.projectName || '') === project.name)
        let environmentTime = 0
        let environmentCount = 0
        let unusedEnvironmentTime = 0
        let unusedEnvironmentCount = 0
        let unusedSetupUsedDom = false
        let trackedTime = 0
        for (const file of projectFiles) {
          if (file.environmentLoad && file.viteEnvironment !== 'ssr') {
            environmentTime += file.environmentLoad
            environmentCount++
            if (
              !this.ctx.isCancelling &&
              file.result?.state === 'pass' &&
              file.result.domUsed === false
            ) {
              const tests = getTests(file)
              if (tests.length > 0 && tests.every((t) => t.result?.state === 'pass')) {
                unusedEnvironmentTime += file.environmentLoad
                unusedEnvironmentCount++
                if (file.result.domUsedInSetup) {
                  unusedSetupUsedDom = true
                }
              }
            }
          }
          trackedTime += trackedFileTime(file)
        }
        return {
          name: project.name,
          environment: project.config.environment,
          pool: project.config.pool,
          isolate: project.config.isolate,
          browser: project.config.browser.enabled,
          poolProvided: project.config.providedOptions.pool,
          isolateProvided: project.config.providedOptions.isolate,
          environmentTime,
          environmentCount,
          unusedEnvironmentTime,
          unusedEnvironmentCount,
          unusedSetupUsedDom,
          partialRun: isFilteredRun,
          trackedTime,
          parallelism: Math.max(1, Math.min(environmentCount, maxWorkers)),
          executionTime,
        }
      })

    const diagnostics = getEnvironmentDiagnostics(inputs)
    if (!diagnostics.length) {
      return false
    }

    for (const diagnostic of diagnostics) {
      const project = this.ctx.projects.find((p) => p.name === diagnostic.name)
      this.log()
      this.log(
        padSummaryTitle('Environment'),
        formatProjectName(project) +
          c.yellow(`${diagnostic.environment} was created ${diagnostic.environmentCount} times`) +
          c.dim(
            ` · ${formatTime(diagnostic.environmentTime)} total, ${Math.round(diagnostic.share * 100)}% of tracked time`,
          ),
      )
      const { unusedDom } = diagnostic
      if (unusedDom) {
        const filesLabel =
          !isFilteredRun && unusedDom.count === diagnostic.environmentCount
            ? 'no test files used the DOM'
            : `${unusedDom.count} of ${diagnostic.environmentCount} test files did not use the DOM`
        const setupNote = unusedDom.setupUsedDom ? c.dim(' (setupFiles used the DOM)') : ''
        this.log(
          padSummaryTitle(''),
          c.yellow(filesLabel) +
            c.dim(` — ~${formatTime(unusedDom.estimatedSaving)} faster with `) +
            c.yellow(`environment: 'node'`) +
            setupNote,
        )
      }
      if (!unusedDom || unusedDom.suggestVmPool) {
        const prefix = unusedDom
          ? 'or create it once per worker with '
          : 'create it once per worker with '
        const alternative = diagnostic.suggestIsolate
          ? c.dim(' (keeps per-file isolation) or ') +
            c.yellow('isolate: false') +
            c.dim(' (shares it across files)')
          : c.dim(' (keeps per-file isolation)')
        this.log(padSummaryTitle(''), c.dim(prefix) + c.yellow(`pool: 'vmThreads'`) + alternative)
      }
      this.log(
        padSummaryTitle(''),
        c.dim('learn more: https://vitest.dev/guide/improving-performance#test-environments'),
      )
    }

    return true
  }

  /**
   * Surfaces repeated evaluation of the same module graph: with `isolate: true`
   * every test file re-imports its whole graph, so suites where files share
   * most of their modules (typically through barrel files) pay the graph cost
   * once per file. The duplication is measured from server-side fetch counts,
   * so suites with disjoint per-file graphs stay quiet.
   */
  private reportImportDiagnostic(files: File[]): boolean {
    if (
      this.ctx.config.watch ||
      this.ctx.state.blobs ||
      !this.ctx.config.experimental.diagnostics.import
    ) {
      return false
    }

    const executionTime = this.end - this.start
    const maxWorkers = this.ctx.config.maxWorkers
    const inputs = this.ctx.projects.map((project) => {
      const projectFiles = files.filter((file) => (file.projectName || '') === project.name)
      let importTime = 0
      let trackedTime = 0
      for (const file of projectFiles) {
        // the transform wait is subtracted because `isolate: false` only avoids
        // re-evaluating modules, the server transforms each of them once either way
        importTime += Math.max((file.collectDuration || 0) - (file.collectFetchDuration || 0), 0)
        trackedTime += trackedFileTime(file)
      }
      const durations = this.ctx.state.metadata[project.name]?.duration
      return {
        name: project.name,
        pool: project.config.pool,
        isolate: project.config.isolate,
        browser: project.config.browser.enabled,
        isolateProvided: project.config.providedOptions.isolate,
        importTime,
        trackedTime,
        fetchCounts: durations ? Object.values(durations).map((times) => times.length) : [],
        fileCount: projectFiles.length,
        parallelism: Math.max(1, Math.min(projectFiles.length, maxWorkers)),
        executionTime,
      }
    })

    const diagnostics = getImportDiagnostics(inputs)
    if (!diagnostics.length) {
      return false
    }

    for (const diagnostic of diagnostics) {
      const project = this.ctx.projects.find((p) => p.name === diagnostic.name)
      this.log()
      this.log(
        padSummaryTitle('Import'),
        formatProjectName(project) +
          c.yellow(
            `${diagnostic.uniqueModules} modules were evaluated ${diagnostic.totalFetches} times`,
          ) +
          c.dim(
            ` · ${formatTime(diagnostic.importTime)} total, ${Math.round(diagnostic.share * 100)}% of tracked time`,
          ),
      )
      this.log(
        padSummaryTitle(''),
        c.dim(`~${formatTime(diagnostic.estimatedSaving)} faster with `) +
          c.yellow('isolate: false') +
          c.dim(' — shared modules are evaluated once per worker instead of once per file'),
      )
      this.log(
        padSummaryTitle(''),
        c.dim('learn more: https://vitest.dev/guide/improving-performance#test-isolation'),
      )
    }

    return true
  }

  /**
   * Surfaces transform-dominated runs: without the fs module cache every
   * `vitest run` transforms the whole module graph from scratch. Enabling
   * `fsModuleCache` persists the results so the next run skips them.
   */
  private reportTransformDiagnostic(files: File[]): boolean {
    if (
      this.ctx.config.watch ||
      this.ctx.state.blobs ||
      !this.ctx.config.experimental.diagnostics.transform
    ) {
      return false
    }

    const executionTime = this.end - this.start
    const inputs = this.ctx.projects.map((project) => {
      const projectFiles = files.filter((file) => (file.projectName || '') === project.name)
      let transformTime = 0
      let trackedTime = 0
      for (const file of projectFiles) {
        transformTime += (file.setupFetchDuration || 0) + (file.collectFetchDuration || 0)
        trackedTime += trackedFileTime(file)
      }
      return {
        name: project.name,
        transformTime,
        trackedTime,
        fsModuleCache: project.config.fsModuleCache === true,
        fsModuleCacheProvided: project.config.providedOptions.fsModuleCache,
        executionTime,
      }
    })

    const diagnostics = getTransformDiagnostics(inputs)
    if (!diagnostics.length) {
      return false
    }

    for (const diagnostic of diagnostics) {
      const project = this.ctx.projects.find((p) => p.name === diagnostic.name)
      this.log()
      this.log(
        padSummaryTitle('Transform'),
        formatProjectName(project) +
          c.yellow(`transforming modules took ${formatTime(diagnostic.transformTime)}`) +
          c.dim(` · ${Math.round(diagnostic.share * 100)}% of tracked time, re-done on every run`),
      )
      this.log(
        padSummaryTitle(''),
        c.dim('persist transforms across runs with ') + c.yellow('fsModuleCache: true'),
      )
      if (isCI) {
        this.log(
          padSummaryTitle(''),
          c.dim('on CI this only helps when the cache directory is persisted between runs'),
        )
      }
      this.log(
        padSummaryTitle(''),
        c.dim('learn more: https://vitest.dev/guide/improving-performance#caching-between-reruns'),
      )
    }

    return true
  }

  /**
   * Surfaces the cost of `isolate: true`: with isolation enabled Vitest spawns a
   * fresh worker (and re-creates the test environment) for every test file. When
   * that repeated startup cost is significant, hint that `isolate: false` would
   * reuse workers across files.
   */
  private reportIsolateDiagnostic(files: File[]): void {
    // opt-out via `experimental.diagnostics.isolate`; the timers it relies on
    // are only shown for a full (non-watch) run
    if (this.ctx.config.watch || !this.ctx.config.experimental.diagnostics.isolate) {
      return
    }

    const state = this.ctx.state
    const numWorkers = state.workersSpawned
    // only meaningful when at least one non-browser project isolates workers
    // without the user having explicitly chosen isolation
    const isolates = this.ctx.projects.some(
      (project) =>
        project.config.isolate &&
        !project.config.browser.enabled &&
        !project.config.providedOptions.isolate,
    )
    if (!numWorkers || !isolates) {
      return
    }

    const numFiles = files.length
    // `startupTime` is the summed (across workers) time spent spawning the worker,
    // loading its bundle and setting up the environment. The environment setup is
    // already part of this window, so it is not added separately.
    const startupTime = state.startupTime
    const avgStartup = startupTime / numWorkers

    // with `isolate: false` the same files would run in ~`parallelism` reused
    // workers instead of spawning a fresh worker for every file
    const parallelism = Math.max(1, Math.min(numFiles, this.ctx.config.maxWorkers))

    // nothing was actually spawned per-file (e.g. a single worker handled everything)
    if (numWorkers <= parallelism) {
      return
    }

    // Spawns are spread across ~`parallelism` lanes, so the wall-clock cost is the
    // summed startup divided by parallelism. Reusing workers leaves ~1 spawn per
    // lane, so the reducible wall-clock time is the rest.
    const wallStartup = startupTime / parallelism

    // Reused workers also keep evaluated modules alive, so every module a later
    // file would re-evaluate is saved as well. Per-module evaluation times are
    // only collected when `importDurations` is enabled — without
    // them the spawn saving is reported as a lower bound ("at least").
    const measuresModules = this.ctx.config.importDurations.limit > 0
    let moduleSavings = 0
    if (measuresModules) {
      // vm pools re-create the module graph per VM context regardless of
      // `isolate`, so only files of `forks`/`threads` projects count
      const eligibleProjects = new Set(
        this.ctx.projects
          .filter(
            (project) =>
              (project.config.pool === 'forks' || project.config.pool === 'threads') &&
              project.config.isolate &&
              !project.config.browser.enabled &&
              !project.config.providedOptions.isolate,
          )
          .map((project) => project.name),
      )
      const moduleSelfTimes = new Map<string, number[]>()
      for (const file of files) {
        if (!eligibleProjects.has(file.projectName || '') || !file.importDurations) {
          continue
        }
        for (const moduleId in file.importDurations) {
          let times = moduleSelfTimes.get(moduleId)
          if (!times) {
            times = []
            moduleSelfTimes.set(moduleId, times)
          }
          times.push(file.importDurations[moduleId].selfTime)
        }
      }
      moduleSavings = estimateModuleEvaluationSaving(moduleSelfTimes.values(), parallelism)
    }

    const estimatedSavings = wallStartup - avgStartup + moduleSavings

    if (!isSavingWorthHinting(estimatedSavings, this.end - this.start)) {
      return
    }

    this.log()
    this.log(
      padSummaryTitle('Isolate'),
      c.yellow(`${numWorkers} workers spawned`) +
        c.dim(` · ~${formatTime(avgStartup)} startup each (spawn + environment, per file)`),
    )
    this.log(
      padSummaryTitle(''),
      c.dim(`${measuresModules ? '' : 'at least '}~${formatTime(estimatedSavings)} faster with `) +
        c.yellow('isolate: false') +
        c.dim(
          measuresModules
            ? ' — reuses workers across files and evaluates shared modules once per worker'
            : ' — reuses workers across files instead of one per file',
        ),
    )
  }

  private reportImportDurations() {
    const { print, failOnDanger, thresholds } = this.ctx.config.importDurations
    if (!print && !failOnDanger) {
      return
    }

    const testModules = this.ctx.state.getTestModules()

    interface ImportEntry {
      importedModuleId: string
      selfTime: number
      external?: boolean
      totalTime: number
      testModule: TestModule
    }

    const allImports: ImportEntry[] = []

    for (const testModule of testModules) {
      const diagnostic = testModule.diagnostic()
      const importDurations = diagnostic.importDurations

      for (const filePath in importDurations) {
        const duration = importDurations[filePath]
        allImports.push({
          importedModuleId: filePath,
          testModule,
          selfTime: duration.selfTime,
          totalTime: duration.totalTime,
          external: duration.external,
        })
      }
    }

    if (allImports.length === 0) {
      return
    }

    let dangerImportsCount = 0
    let hasWarnImports = false
    let totalSelfTime = 0
    let totalTotalTime = 0
    for (const imp of allImports) {
      if (imp.totalTime >= thresholds.danger) {
        dangerImportsCount++
      }
      if (imp.totalTime >= thresholds.warn) {
        hasWarnImports = true
      }
      totalSelfTime += imp.selfTime
      totalTotalTime += imp.totalTime
    }
    const hasDangerImports = dangerImportsCount > 0

    // Determine if we should print
    const shouldFail = failOnDanger && hasDangerImports
    const shouldPrint = print === true || (print === 'on-warn' && hasWarnImports) || shouldFail
    if (!shouldPrint) {
      return
    }

    const sortedImports = allImports.sort((a, b) => b.totalTime - a.totalTime)
    const maxTotalTime = sortedImports[0].totalTime
    const limit = this.ctx.config.importDurations.limit
    const topImports = sortedImports.slice(0, limit)
    const slowestImport = sortedImports[0]

    this.log()
    this.log(c.bold('Import Duration Breakdown') + c.dim(` (Top ${limit})`))
    this.log()
    this.log(c.dim(`${'Module'.padEnd(50)} ${'Self'.padStart(6)} ${'Total'.padStart(6)}`))

    // if there are multiple files, it's highly possible that some of them will import the same large file
    // we group them to show the distinction between those files more easily
    //     Import Duration Breakdown (Top 10)
    //
    //     Module                                              Self     Total
    //     .../fields/FieldFile/__tests__/FieldFile.spec.ts     7ms    1.01s  ████████████████████
    //      ↳ tests/support/components/index.ts                 0ms     861ms █████████████████░░░
    //      ↳ tests/support/components/renderComponent.ts      59ms     861ms █████████████████░░░
    //     ...s__/apps/desktop/form-updater.desktop.spec.ts     8ms     991ms ████████████████████
    //     ...sts__/apps/mobile/form-updater.mobile.spec.ts    11ms     990ms ████████████████████
    //     shared/components/Form/__tests__/Form.spec.ts        5ms     988ms ████████████████████
    //      ↳ tests/support/components/index.ts                 0ms     935ms ███████████████████░
    //      ↳ tests/support/components/renderComponent.ts      61ms     935ms ███████████████████░
    //     ...ditor/features/link/__test__/LinkForm.spec.ts     7ms     972ms ███████████████████░
    //      ↳ tests/support/components/renderComponent.ts      56ms     936ms ███████████████████░

    const groupedImports = Object.entries(
      groupBy(topImports, (i) => i.testModule.id),
      // the first one is always the highest because the modules are already sorted
    ).sort(([, imps1], [, imps2]) => imps2[0].totalTime - imps1[0].totalTime)

    for (const [_, group] of groupedImports) {
      group.forEach((imp, index) => {
        const barWidth = 20
        const filledWidth = Math.round((imp.totalTime / maxTotalTime) * barWidth)
        const bar = c.cyan('█'.repeat(filledWidth)) + c.dim('░'.repeat(barWidth - filledWidth))

        // only show the arrow if there is more than 1 group
        const pathDisplay = this.ellipsisPath(
          imp.importedModuleId,
          imp.external,
          groupedImports.length > 1 && index > 0,
        )

        this.log(
          `${pathDisplay} ${this.importDurationTime(imp.selfTime)} ${this.importDurationTime(imp.totalTime)}  ${bar}`,
        )
      })
    }

    this.log()
    this.log(c.dim('Total imports: ') + allImports.length)
    this.log(c.dim('Slowest import (total-time): ') + formatTime(slowestImport.totalTime))
    this.log(
      c.dim('Total import time (self/total): ') +
        formatTime(totalSelfTime) +
        c.dim(' / ') +
        formatTime(totalTotalTime),
    )

    // Fail if danger threshold exceeded
    if (shouldFail) {
      this.log()
      this.ctx.logger.error(
        `ERROR: ${dangerImportsCount} import(s) exceeded the danger threshold of ${thresholds.danger}ms`,
      )
      process.exitCode = 1
    }
  }

  private importDurationTime(duration: number) {
    const { thresholds } = this.ctx.config.importDurations
    const color =
      duration >= thresholds.danger
        ? c.red
        : duration >= thresholds.warn
          ? c.yellow
          : (c: string) => c
    return color(formatTime(duration).padStart(6))
  }

  private ellipsisPath(path: string, external: boolean | undefined, nested: boolean) {
    const pathDisplay = this.relative(path)
    const color = external ? c.magenta : (c: string) => c
    const slicedPath = pathDisplay.slice(-44)
    let title = ''
    if (pathDisplay.length > slicedPath.length) {
      title += '...'
    }
    if (nested) {
      title = ` ${F_DOWN_RIGHT} ${title}`
    }
    title += slicedPath
    return color(title.padEnd(50))
  }

  private printErrorsSummary(files: File[], errors: unknown[]) {
    const suites = getSuites(files)
    const tests = getTests(files)

    const failedSuites = suites.filter((i) => i.result?.errors)
    const failedTests = tests.filter((i) => i.result?.state === 'fail')
    const suiteErrors = groupTaskErrors(failedSuites)
    const testErrors = groupTaskErrors(failedTests)
    const failedTotal = suiteErrors.length + testErrors.length

    let current = 1
    const errorDivider = () =>
      this.error(`${c.red(c.dim(divider(`[${current++}/${failedTotal}]`, undefined, 1)))}\n`)

    if (failedSuites.length) {
      this.error(`\n${errorBanner(`Failed Suites ${failedSuites.length}`)}\n`)
      this.printTaskErrors(suiteErrors, errorDivider)
    }

    if (failedTests.length) {
      this.error(`\n${errorBanner(`Failed Tests ${failedTests.length}`)}\n`)
      this.printTaskErrors(testErrors, errorDivider)
    }

    if (errors.length) {
      this.ctx.logger.printUnhandledErrors(errors)
      this.error()
    }
  }

  private printLeaksSummary() {
    const leaks = this.ctx.state.leakSet

    if (leaks.size === 0) {
      return 0
    }

    const leakWithStacks = new Map<string, { leak: AsyncLeak; stacks: ParsedStack[] }>()

    // Leaks can be duplicate, where type and position are identical
    for (const leak of leaks) {
      const stacks = parseStacktrace(leak.stack)

      if (stacks.length === 0) {
        continue
      }

      const filename = this.relative(leak.filename)
      const key = `${filename}:${stacks[0].line}:${stacks[0].column}:${leak.type}`

      if (leakWithStacks.has(key)) {
        continue
      }

      leakWithStacks.set(key, { leak, stacks })
    }

    this.error(`\n${errorBanner(`Async Leaks ${leakWithStacks.size}`)}\n`)

    for (const { leak, stacks } of leakWithStacks.values()) {
      const filename = this.relative(leak.filename)
      this.ctx.logger.error(c.red(`${leak.type} leaking in ${filename}`))

      try {
        const sourceCode = readFileSync(stacks[0].file, 'utf-8')

        this.ctx.logger.error(
          generateCodeFrame(
            sourceCode.length > 100_000
              ? sourceCode
              : this.ctx.logger.highlight(stacks[0].file, sourceCode),
            undefined,
            stacks[0],
          ),
        )
      } catch {
        // ignore error, do not produce more detailed message with code frame.
      }

      printStack(
        this.ctx.logger,
        this.ctx.getProjectByName(leak.projectName),
        stacks,
        stacks[0],
        {},
      )
    }

    return leakWithStacks.size
  }

  protected printPerProjectBenchmarks(): void {
    if (this._perProjectBenchmarks.size === 0) {
      return
    }

    let hasComparable = false
    for (const projectMap of this._perProjectBenchmarks.values()) {
      if (projectMap.size > 1) {
        hasComparable = true
        break
      }
    }
    if (!hasComparable) {
      return
    }

    this.log('')
    this.log(divider(c.bold(c.bgBlue(` Cross-Project Benchmark Comparison `)), null, null, c.blue))

    for (const [benchName, projectMap] of this._perProjectBenchmarks) {
      const tasks = [...projectMap.entries()]
        .sort((a, b) => a[1].latency.mean - b[1].latency.mean)
        .map(([projectName, task], index) => ({ ...task, name: projectName, rank: index + 1 }))

      if (tasks.length <= 1) {
        continue
      }

      this.log('')
      this.log(`  ${c.dim(benchName)}`)
      this.printBenchmarkTable([{ name: benchName, tasks }], '', 'project')
    }

    this.log('')
  }

  protected printBenchmarkTable(
    benchmarks: readonly TestBenchmark[],
    basePadding: string,
    columnName = 'name',
  ): void {
    let printedCount = 0
    for (const benchmark of benchmarks) {
      const { tasks } = benchmark
      if (tasks.length === 0) {
        continue
      }

      if (printedCount > 0) {
        this.log('')
      }

      const rows = tasks.map((t) => renderBenchmarkRow(t))
      const tableHead = [columnName, ...BENCH_TABLE_HEAD]
      const widths = computeBenchColumnWidths(tableHead, rows)
      const indent = ` ${basePadding}  `

      this.log(`${indent}${padBenchRow(tableHead, widths).map(c.bold).join('  ')}`)
      printedCount++

      for (const task of tasks) {
        const padded = padBenchRow(renderBenchmarkRow(task), widths)
        let row = [
          padded[0],
          c.blue(padded[1]),
          c.cyan(padded[2]),
          c.cyan(padded[3]),
          c.cyan(padded[4]),
          c.cyan(padded[5]),
          c.cyan(padded[6]),
          c.cyan(padded[7]),
          c.cyan(padded[8]),
          c.dim(padded[9]),
          c.dim(padded[10]),
        ].join('  ')

        if (task.rank === 1 && tasks.length > 1) {
          row += c.bold(c.green('   fastest'))
        }

        if (task.rank === tasks.length && tasks.length > 2) {
          row += c.bold(c.gray('   slowest'))
        }

        this.log(`${indent}${row}`)
      }
    }
  }

  private printSeedDetails(test: Test, details: SeedDetail[], showName: boolean): void {
    const log = (key: string, value: string) =>
      this.error(`${padSummaryTitle(key)} ${indentSeedDetail(value)}`)
    if (showName) {
      log('Test', this.getFullName(test, separator))
    }
    for (const { key, value, warning } of details) {
      log(key, warning ? formatSeedWarning(value) : key === 'Replay' ? c.dim(value) : value)
    }
    this.error()
  }

  private printTaskErrors(groups: ErrorGroup[], errorDivider: () => void) {
    for (const group of groups) {
      const { sources } = group
      const tasks = sources.map(({ task }) => task)
      const attemptsByTask = new Map<Task, (TaskResultAttempt | undefined)[]>()
      for (const { task, attempt } of sources) {
        attemptsByTask.set(task, [...(attemptsByTask.get(task) ?? []), attempt])
      }
      const replaySeeds = new Map(
        [...attemptsByTask].map(([task, attempts]) => [
          task,
          task.type === 'test' ? getReplaySeed(task, attempts) : undefined,
        ]),
      )
      const seedDetails = new Map(
        [...attemptsByTask].map(([task, attempts]): [Task, SeedDetail[]] => {
          const replaySeed = replaySeeds.get(task)
          if (task.type !== 'test') {
            return [task, []]
          }
          return [
            task,
            replaySeed
              ? getSeedDetails(this.ctx, task, attempts, replaySeed)
              : getExampleDetails(this.ctx, task, attempts),
          ]
        }),
      )
      const error = getShownError(group, replaySeeds.get(sources[0].task))
      // with many seeds, only the runs of the replay seed show their screenshots and traces
      const shownAttemptsByTask = new Map(
        [...attemptsByTask].map(([task, attempts]) => {
          const seed = replaySeeds.get(task)
          return [
            task,
            [...new Set(attempts)].filter((attempt) => !attempt?.seed || attempt.seed === seed),
          ]
        }),
      )
      const screenshotPaths = [...shownAttemptsByTask].flatMap(([task, attempts]) =>
        attempts.flatMap((attempt) => (attempt ? getFailureScreenshotPaths(task, attempt) : [])),
      )
      for (const [task, attempts] of attemptsByTask) {
        const filepath = (task as File)?.filepath || ''
        const projectName = (task as File)?.projectName || task.file?.projectName || ''
        const project = this.ctx.projects.find((p) => p.name === projectName)

        let name = this.getFullName(task, separator)

        // the seed details show the attempts below the error
        const attemptLabel = !seedDetails.get(task)?.length && formatErrorAttempts(task, attempts)
        if (attemptLabel) {
          name += c.dim(` (${attemptLabel})`)
        }

        if (filepath) {
          name += c.dim(` [ ${this.relative(filepath)} ]`)
        }

        const label = this.ctx.state.blobs && task.file?.meta?.__vitest_label__
        this.ctx.logger.error(
          `${c.bgRed(c.bold(' FAIL '))} ${formatProjectName(project)}${label ? `${c.bgCyan(c.bold(` ${label} `))} ` : ''}${name}`,
        )
      }

      this.ctx.logger.printError(error, {
        project: this.ctx.getProjectByName(tasks[0].file.projectName || ''),
        verbose: this.verbose,
        screenshotPaths,
      })

      for (const [task, attempts] of shownAttemptsByTask) {
        for (const attempt of attempts) {
          const timeline =
            task.type === 'test' &&
            attempt &&
            formatTraceTimeline(task, attempt, this.ctx.config.root)
          if (timeline) {
            this.error(`${timeline}\n`)
          }
        }
      }

      const annotations = getShownAnnotations(tasks[0], shownAttemptsByTask.get(tasks[0]) ?? [])
      if (annotations.length) {
        const test = this.ctx.state.getReportedEntity(tasks[0]) as TestCase
        this.printAnnotations(test, 'error', 1, annotations)
        this.error()
      }

      for (const [task, details] of seedDetails) {
        if (task.type === 'test' && details.length) {
          this.printSeedDetails(task, details, attemptsByTask.size > 1)
        }
      }

      errorDivider()
    }
  }
}

function getFailureScreenshotPaths(task: Task, attempt: TaskResultAttempt): string[] {
  if (task.type !== 'test') {
    return []
  }
  const paths: string[] = []
  for (const artifact of task.artifacts) {
    if (
      artifact.type === 'internal:failureScreenshot' &&
      artifact.attachments.length &&
      artifact.retryIndex === attempt.retryIndex &&
      artifact.repeatIndex === attempt.repeatIndex
    ) {
      paths.push(artifact.attachments[0].originalPath)
    }
  }
  return paths
}

function sum<T>(items: T[], cb: (_next: T) => number | undefined) {
  return items.reduce((total, next) => {
    return total + Math.max(cb(next) || 0, 0)
  }, 0)
}

/**
 * Summed time of all tracked phases of a file. The transform wait is part of
 * `setupDuration`/`collectDuration`, so it is not added separately.
 */
function trackedFileTime(file: File): number {
  return (
    (file.environmentLoad || 0) +
    (file.setupDuration || 0) +
    (file.collectDuration || 0) +
    (file.prepareDuration || 0) +
    (file.result?.duration || 0)
  )
}

function getIndentation(suite: Task, level = 1): number {
  if (suite.suite && !('filepath' in suite.suite)) {
    return getIndentation(suite.suite, level + 1)
  }

  return level
}
