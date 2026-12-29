import type { CoverageMap } from '@vitest/istanbul-lib-coverage'
import type { SnapshotSummary } from '@vitest/snapshot'
import type { SerializedError } from '@vitest/utils'
import type { File, Suite, TaskMeta, TaskState, TestBenchmark } from '../../runtime/runner/types'
import type { FailedSeed } from '../../types/general'
import type { Vitest } from '../core'
import type { Reporter, TestRunEndReason } from '../types/reporter'
import type { TestModule } from './reported-tasks'
import { existsSync, promises as fs } from 'node:fs'
import { dirname, resolve } from 'pathe'
import { getOutputFile } from '../../utils/config-helpers'
import { getSuites, getTests } from '../../utils/tasks'
import { getFailedSeeds, getRunSeeds } from './renderers/seeds'

// for compatibility reasons, the reporter produces a JSON similar to the one produced by the Jest JSON reporter
// the following types are extracted from the Jest repository (and simplified)
// the commented-out fields are the missing ones

type Status = 'passed' | 'failed' | 'skipped' | 'pending' | 'todo' | 'disabled'
type Milliseconds = number
interface Callsite {
  line: number
  column: number
}

const StatusMap: Record<TaskState, Status> = {
  fail: 'failed',
  only: 'pending',
  pass: 'passed',
  run: 'pending',
  skip: 'skipped',
  todo: 'todo',
  queued: 'pending',
}

export interface JsonAssertionResult {
  ancestorTitles: Array<string>
  fullName: string
  status: Status
  title: string
  meta: TaskMeta
  duration?: Milliseconds | null
  failureMessages: Array<string> | null
  location?: Callsite | null
  tags: string[]
  benchmarks: TestBenchmark[]
  /**
   * The seeds of the failed attempts that used `context.random` or `vi.useFakeRandom()`.
   */
  failedSeeds?: FailedSeed[]
}

export interface JsonTestResult {
  message: string
  name: string
  status: 'failed' | 'passed'
  startTime: number
  endTime: number
  assertionResults: Array<JsonAssertionResult>
  // summary: string
  // coverage: unknown
}

export interface JsonTestResults {
  numFailedTests: number
  numFailedTestSuites: number
  numPassedTests: number
  numPassedTestSuites: number
  numPendingTests: number
  numPendingTestSuites: number
  numTodoTests: number
  numTotalTests: number
  numTotalTestSuites: number
  startTime: number
  success: boolean
  testResults: Array<JsonTestResult>
  snapshot: SnapshotSummary
  coverageMap?: CoverageMap | null | undefined
  /**
   * The seed of the run. In a merged report, it is set only if all blobs have the same seed.
   */
  runSeed?: string
  // numRuntimeErrorTestSuites: number
  // wasInterrupted: boolean
}

export interface JsonOptions {
  outputFile?: string
  /**
   * Print the report to stdout instead of writing it to a file.
   * Ignored when {@link outputFile} is set.
   * @default false
   */
  stdout?: boolean
  /** @experimental */
  filterMeta?: (key: string, value: unknown) => unknown
}

export class JsonReporter implements Reporter {
  start = 0
  ctx!: Vitest
  options: JsonOptions
  coverageMap?: CoverageMap

  constructor(options: JsonOptions) {
    this.options = options
  }

  onInit(ctx: Vitest): void {
    this.ctx = ctx
    this.start = Date.now()
    this.coverageMap = undefined
  }

  onCoverage(coverageMap: unknown): void {
    this.coverageMap = coverageMap as CoverageMap
  }

  async onTestRunEnd(
    testModules: ReadonlyArray<TestModule>,
    _unhandledErrors: ReadonlyArray<SerializedError>,
    reason: TestRunEndReason,
  ): Promise<void> {
    const files = testModules.map((testModule) => testModule.task)

    const suites = getSuites(files)
    const numTotalTestSuites = suites.length
    const tests = getTests(files)
    const numTotalTests = tests.length

    const unfinishedFiles = new Set<Suite>(files.filter(isUnfinished))

    const numFailedTestSuites = suites.filter(
      (s) => s.result?.state === 'fail' || unfinishedFiles.has(s),
    ).length
    const numPendingTestSuites = suites.filter(
      (s) =>
        !unfinishedFiles.has(s) &&
        (s.result?.state === 'run' || s.result?.state === 'queued' || s.mode === 'todo'),
    ).length
    const numPassedTestSuites = numTotalTestSuites - numFailedTestSuites - numPendingTestSuites

    const numFailedTests = tests.filter((t) => t.result?.state === 'fail').length
    const numPassedTests = tests.filter((t) => t.result?.state === 'pass').length
    const numPendingTests = tests.filter(
      (t) =>
        t.result?.state === 'run' ||
        t.result?.state === 'queued' ||
        t.mode === 'skip' ||
        t.result?.state === 'skip',
    ).length
    const numTodoTests = tests.filter((t) => t.mode === 'todo').length
    const testResults: Array<JsonTestResult> = []

    const success =
      !!(files.length > 0 || this.ctx.config.passWithNoTests) &&
      numFailedTestSuites === 0 &&
      numFailedTests === 0 &&
      !(this.ctx._unmatchedNamePattern && reason === 'failed')
    const { filterMeta } = this.options

    for (const file of files) {
      const tests = getTests([file])
      let startTime = tests.reduce(
        (prev, next) => Math.min(prev, next.result?.startTime ?? Number.POSITIVE_INFINITY),
        Number.POSITIVE_INFINITY,
      )
      if (startTime === Number.POSITIVE_INFINITY) {
        startTime = this.start
      }

      const endTime = tests.reduce(
        (prev, next) =>
          Math.max(prev, (next.result?.startTime ?? 0) + (next.result?.duration ?? 0)),
        startTime,
      )
      const assertionResults = tests.map((t) => {
        const ancestorTitles: string[] = []
        let iter: Suite | undefined = t.suite
        while (iter) {
          ancestorTitles.push(iter.name)
          iter = iter.suite
        }
        ancestorTitles.reverse()
        const failedSeeds = getFailedSeeds(this.ctx, t)

        return {
          ancestorTitles,
          fullName: t.name ? [...ancestorTitles, t.name].join(' ') : ancestorTitles.join(' '),
          status: StatusMap[t.result?.state || t.mode] || 'skipped',
          title: t.name,
          duration: t.result?.duration,
          failureMessages: t.result?.errors?.map((e) => e.stack || e.message) || [],
          location: t.location,
          meta: filterMeta
            ? (() => {
                const filtered: Record<string, unknown> = {}
                for (const key in t.meta) {
                  const value = t.meta[key as keyof TaskMeta]
                  if (filterMeta(key, value)) {
                    filtered[key] = value
                  }
                }
                return filtered
              })()
            : t.meta,
          tags: t.tags || [],
          benchmarks: t.benchmarks,
          failedSeeds: failedSeeds.length ? failedSeeds : undefined,
        } satisfies JsonAssertionResult
      })

      if (tests.some((t) => t.result?.state === 'run' || t.result?.state === 'queued')) {
        this.ctx.logger.warn(
          'WARNING: Some tests are still running when generating the JSON report.' +
            'This is likely an internal bug in Vitest.' +
            'Please report it to https://github.com/vitest-dev/vitest/issues',
        )
      }

      const hasFailedTests = tests.some((t) => t.result?.state === 'fail')

      testResults.push({
        assertionResults,
        startTime,
        endTime,
        status:
          unfinishedFiles.has(file) || file.result?.state === 'fail' || hasFailedTests
            ? 'failed'
            : 'passed',
        message: file.result?.errors?.[0]?.message ?? '',
        name: file.filepath,
      })
    }

    const runSeeds = getRunSeeds(this.ctx)
    const result: JsonTestResults = {
      numTotalTestSuites,
      numPassedTestSuites,
      numFailedTestSuites,
      numPendingTestSuites,
      numTotalTests,
      numPassedTests,
      numFailedTests,
      numPendingTests,
      numTodoTests,
      snapshot: this.ctx.snapshot.summary,
      startTime: this.start,
      success,
      testResults,
      coverageMap: this.coverageMap,
      runSeed: runSeeds.length === 1 ? runSeeds[0] : undefined,
    }

    const resultString = JSON.stringify(result)
    const outputFile = this.options.outputFile ?? getOutputFile(this.ctx.config, 'json')

    if (outputFile) {
      const reportFile = resolve(this.ctx.config.root, outputFile)

      const outputDirectory = dirname(reportFile)
      if (!existsSync(outputDirectory)) {
        await fs.mkdir(outputDirectory, { recursive: true })
      }

      await fs.writeFile(reportFile, resultString, 'utf-8')
      this.ctx.logger.log(`JSON report written to ${reportFile}`)
    } else if (this.options.stdout) {
      this.ctx.logger.log(resultString)
    } else {
      const report = this.ctx.createReport('json')
      await report.writeFile('output.json', resultString)
      this.ctx.logger.log(`JSON report written to ${resolve(report.root, 'output.json')}`)
    }
  }
}

// the file did not finish, for example because its worker crashed
// (same as `pending` or `queued` in `TestModule.state()`)
function isUnfinished(file: File): boolean {
  const state = file.result?.state
  return (
    file.mode !== 'skip' &&
    file.mode !== 'todo' &&
    (state == null || state === 'run' || state === 'only' || state === 'queued')
  )
}
