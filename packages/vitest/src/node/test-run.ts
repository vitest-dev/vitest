import type { SerializedError } from '@vitest/utils'
import type { BrowserTraceData } from '@vitest/utils/trace'
import type {
  File as RunnerTestFile,
  TaskEventData,
  TaskEventPack,
  TaskResultPack,
  TaskUpdateEvent,
  TestArtifact,
  TestAttachment,
  TestBenchmark,
} from '../runtime/runner/types'
import type { UserConsoleLog } from '../types/general'
import type { Vitest } from './core'
import type { TestProject } from './project'
import type {
  ReportedHookContext,
  TestCase,
  TestCollection,
  TestModule,
} from './reporters/reported-tasks'
import type { TestSpecification } from './test-specification'
import type { TestRunEndReason } from './types/reporter'
import assert from 'node:assert'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir } from 'node:fs/promises'
import { isPrimitive, limitFileName, sanitizeFilePath } from '@vitest/utils/helpers'
import { serializeValue } from '@vitest/utils/serialize'
import { parseErrorStacktrace, parseStacktrace } from '@vitest/utils/source-map'
import { extractSourcemapFromFile } from '@vitest/utils/source-map/node'
import mime from 'mime/lite'
import { basename, extname, relative, resolve } from 'pathe'
import { getTests } from '../utils/tasks'
import { withLabel } from './reporters/renderers/utils'
import { findSimilarTestNames } from './similar-names'

export interface UnmatchedNamePattern {
  pattern: RegExp
  tests: number
  files: number
  similarNames: string[]
}

export class TestRun {
  private externalSourceMaps = new Map<string, unknown>()
  // the first project that attached each file in this run
  private attachmentProjects = new Map<string, string>()
  private warnedProjectPairs = new Set<string>()

  constructor(private vitest: Vitest) {}

  async start(specifications: TestSpecification[]): Promise<void> {
    this.externalSourceMaps.clear()
    this.attachmentProjects.clear()
    this.warnedProjectPairs.clear()
    this.vitest._unmatchedNamePattern = undefined
    const filepaths = specifications.map((spec) => spec.moduleId)
    this.vitest.state.collectPaths(filepaths)

    await this.vitest.report('onTestRunStart', [...specifications])
  }

  async enqueued(project: TestProject, file: RunnerTestFile): Promise<void> {
    this.vitest.state.collectFiles(project, [file])
    const testModule = this.vitest.state.getReportedEntity(file) as TestModule
    await this.vitest.report('onTestModuleQueued', testModule)
  }

  async collected(project: TestProject, files: RunnerTestFile[]): Promise<void> {
    this.vitest.state.collectFiles(project, files)
    await Promise.all(
      files.map((file) => {
        const testModule = this.vitest.state.getReportedEntity(file) as TestModule
        return this.vitest.report('onTestModuleCollected', testModule)
      }),
    )
  }

  async log(log: UserConsoleLog): Promise<void> {
    this.vitest.state.updateUserLog(log)
    await this.vitest.report('onUserConsoleLog', log).catch((error) => {
      this.vitest.state.catchError(serializeValue(error), 'Unhandled Reporter Error')
    })
  }

  async recordBenchmark(testId: string, benchmark: TestBenchmark): Promise<void> {
    const testCase = this.getTestCaseById(testId, 'Benchmark')
    testCase.task.benchmarks.push(benchmark)
    await this.vitest.report('onTestCaseBenchmark', testCase, benchmark)
  }

  async recordArtifact<Artifact extends TestArtifact>(
    testId: string,
    artifact: Artifact,
  ): Promise<Artifact> {
    const testCase = this.getTestCaseById(testId, 'Artifact')

    // annotations won't resolve as artifacts for backwards compatibility until next major
    if (artifact.type === 'internal:annotation') {
      await this.resolveTestAttachment(
        testCase,
        artifact.annotation.attachment,
        artifact.annotation.message,
      )

      testCase.task.annotations.push(artifact.annotation)

      await this.vitest.report('onTestCaseAnnotate', testCase, artifact.annotation)

      return artifact
    }

    if (Array.isArray(artifact.attachments)) {
      await Promise.all(
        artifact.attachments.map((attachment) => this.resolveTestAttachment(testCase, attachment)),
      )
    }

    if (artifact.type === 'internal:browserTrace') {
      const { entries } = artifact.data as BrowserTraceData
      for (const entry of entries) {
        if (entry.stack && !entry.location) {
          entry.location = this.getStackLocation(testCase.project, testCase.task.file, entry.stack)
        }
      }
    }

    testCase.task.artifacts.push(artifact)

    await this.vitest.report('onTestCaseArtifactRecord', testCase, artifact)

    return artifact
  }

  async updated(update: TaskResultPack[], events: TaskEventPack[]): Promise<void> {
    this.syncUpdateStacks(update)
    this.vitest.state.updateTasks(update)

    for (const [id, event, data] of events) {
      await this.reportEvent(id, event, data).catch((error) => {
        this.vitest.state.catchError(serializeValue(error), 'Unhandled Reporter Error')
      })
    }

    // TODO: what is the order or reports here?
    // "onTaskUpdate" in parallel with others or before all or after all?
    // TODO: error handling - what happens if custom reporter throws an error?
    await this.vitest.report('onTaskUpdate', update, events)
  }

  private getTestCaseById(testId: string, recordType: string) {
    const task = this.vitest.state.idMap.get(testId)
    const entity = task && this.vitest.state.getReportedEntity(task)

    assert(task && entity, `Entity must be found for task ${task?.name || testId}`)
    assert(
      entity.type === 'test',
      `${recordType} can only be recorded on a test, instead got ${entity.type}`,
    )
    return entity
  }

  async end(
    specifications: TestSpecification[],
    errors: unknown[],
    coverage?: unknown,
  ): Promise<void> {
    if (coverage) {
      await this.vitest.report('onCoverage', coverage)
    }

    const modules = specifications.map((spec) => spec.testModule).filter((s) => s != null)

    // by this point, the run will be marked as failed if there are any errors,
    // should it be done by testRun.end?
    let state: TestRunEndReason = this.vitest.isCancelling
      ? 'interrupted'
      : this.hasFailed(modules)
        ? 'failed'
        : 'passed'

    if (!errors.length && (state === 'passed' || (state === 'failed' && !modules.length))) {
      const unmatched = this.getUnmatchedNamePattern(specifications)
      this.vitest._unmatchedNamePattern = unmatched

      const { watch, shard, passWithNoTests } = this.vitest.config
      // the matching tests can be in another shard
      if (unmatched && !watch && !shard && !passWithNoTests) {
        state = 'failed'
      }
    }

    if (state !== 'passed') {
      process.exitCode = 1
    }

    await this.vitest.report('onTestRunEnd', modules, [...errors] as SerializedError[], state)
  }

  private getUnmatchedNamePattern(
    specifications: TestSpecification[],
  ): UnmatchedNamePattern | undefined {
    const pattern = this.vitest.getGlobalTestNamePattern()
    if (!pattern || specifications.some((spec) => spec.testNamePattern)) {
      return
    }
    // includes the files that `preParse` or the watcher excluded from this run
    const files = this.vitest.state.getFiles()
    const names = getTests(files).map((test) => test.fullTestName)
    // unlike `test`, `search` ignores `lastIndex` of global patterns
    if (!names.length || names.some((name) => name.search(pattern) !== -1)) {
      return
    }
    return {
      pattern,
      tests: names.length,
      files: files.length,
      similarNames: findSimilarTestNames(pattern, names),
    }
  }

  private hasFailed(modules: TestModule[]) {
    if (!modules.length) {
      return !this.vitest.config.passWithNoTests
    }

    return modules.some((m) => {
      const state = m.state()
      return !m.ok() || state === 'pending' || state === 'queued'
    })
  }

  // make sure the error always has a "stacks" property
  private syncUpdateStacks(update: TaskResultPack[]): void {
    update.forEach(([taskId, result]) => {
      const task = this.vitest.state.idMap.get(taskId)
      const isBrowser = task && task.file.pool === 'browser'
      // the worker sends the whole result in each update, so the stacks that the previous update
      // parsed are kept
      const previous = task?.result

      result?.errors?.forEach((error, i) => {
        if (isPrimitive(error)) {
          return
        }

        const parsed = previous?.errors?.[i]
        if (error.stack && parsed?.stacks && parsed.stack === error.stack) {
          error.stacks = parsed.stacks
          return
        }

        const project = this.vitest.getProjectByName(task!.file.projectName || '')
        if (isBrowser) {
          error.stacks =
            project.browser?.parseErrorStacktrace(error, {
              frameFilter: project.config.onStackTrace,
            }) || []
        } else {
          error.stacks = parseErrorStacktrace(error, {
            frameFilter: project.config.onStackTrace,
            getSourceMap: (file) => this.getExternalSourceMap(project, file),
          })
        }
      })

      result?.attempts?.forEach((attempt, i) => {
        attempt.shrink?.calls.forEach((call, j) => {
          if (!task || !call.stack || call.location) {
            return
          }
          const mapped = previous?.attempts?.[i]?.shrink?.calls[j]
          if (mapped?.stack === call.stack) {
            call.location = mapped.location
            return
          }
          const project = this.vitest.getProjectByName(task.file.projectName || '')
          call.location = this.getStackLocation(project, task.file, call.stack)
        })
        attempt.divergence?.nextRun?.calls?.forEach((call, j) => {
          if (!task || !call.stack || call.location) {
            return
          }
          const mapped = previous?.attempts?.[i]?.divergence?.nextRun?.calls?.[j]
          if (mapped?.stack === call.stack) {
            call.location = mapped.location
            return
          }
          const project = this.vitest.getProjectByName(task.file.projectName || '')
          call.location = this.getStackLocation(project, task.file, call.stack)
        })
      })
    })
  }

  // locations of browser tests need the browser server's source maps here, while node stacks are
  // already mapped in the worker except for external modules
  private getStackLocation(
    project: TestProject,
    file: RunnerTestFile,
    stack: string,
  ): { file: string; line: number; column: number } | undefined {
    const [frame] =
      file.pool === 'browser'
        ? project.browser?.parseStacktrace(stack, { firstOnly: true }) || []
        : parseStacktrace(stack, {
            firstOnly: true,
            getSourceMap: (file) => this.getExternalSourceMap(project, file),
          })
    return frame && { file: frame.file, line: frame.line, column: frame.column }
  }

  private getExternalSourceMap(project: TestProject, file: string): unknown {
    // This only handles external modules since
    // source map is already applied for inlined modules.
    // Module node exists due to Vitest fetch module,
    // but transformResult should be empty for external modules.
    // TODO: this uses client module graph and thus miss detects
    // inlined modules in ssr environment as if external.
    const mod = project.vite.moduleGraph.getModuleById(file)
    if (mod?.transformResult) {
      return undefined
    }
    if (!this.externalSourceMaps.has(file)) {
      const map = existsSync(file)
        ? extractSourcemapFromFile(readFileSync(file, 'utf-8'), file)?.map
        : undefined
      this.externalSourceMaps.set(file, map)
    }
    return this.externalSourceMaps.get(file)
  }

  private async reportEvent(id: string, event: TaskUpdateEvent, data: TaskEventData | undefined) {
    const task = this.vitest.state.idMap.get(id)
    const entity = task && this.vitest.state.getReportedEntity(task)

    assert(task && entity, `Entity must be found for task ${task?.name || id}`)

    if (event === 'suite-failed-early' && entity.type === 'module') {
      // the file failed during import
      await this.vitest.report('onTestModuleStart', entity)
      await this.vitest.report('onTestModuleEnd', entity)
      return
    }

    if (event === 'suite-prepare' && entity.type === 'suite') {
      return await this.vitest.report('onTestSuiteReady', entity)
    }

    if (event === 'suite-prepare' && entity.type === 'module') {
      return await this.vitest.report('onTestModuleStart', entity)
    }

    if (event === 'suite-finished') {
      assert(
        entity.type === 'suite' || entity.type === 'module',
        'Entity type must be suite or module',
      )

      if (entity.state() === 'skipped') {
        // everything inside suite or a module is skipped,
        // so we won't get any children events
        // we need to report everything manually
        await this.reportChildren(entity.children)
      }

      if (entity.type === 'module') {
        await this.vitest.report('onTestModuleEnd', entity)
      } else {
        await this.vitest.report('onTestSuiteResult', entity)
      }

      return
    }

    if (event === 'test-cancel' && entity.type === 'test') {
      // This is used to just update state of the task
      return
    }

    if (event === 'test-prepare' && entity.type === 'test') {
      return await this.vitest.report('onTestCaseReady', entity)
    }

    if (event === 'test-finished' && entity.type === 'test') {
      return await this.vitest.report('onTestCaseResult', entity)
    }

    if (event === 'test-shrink' && entity.type === 'test' && data?.shrink) {
      return await this.vitest.report('onTestCaseShrink', entity, data.shrink)
    }

    if (event.startsWith('before-hook') || event.startsWith('after-hook')) {
      const isBefore = event.startsWith('before-hook')

      const hook: ReportedHookContext =
        entity.type === 'test'
          ? {
              name: isBefore ? 'beforeEach' : 'afterEach',
              entity,
            }
          : {
              name: isBefore ? 'beforeAll' : 'afterAll',
              entity,
            }

      if (event.endsWith('-start')) {
        await this.vitest.report('onHookStart', hook)
      } else {
        await this.vitest.report('onHookEnd', hook)
      }

      // this can only happen in --merge-reports, and annotation is already resolved
      if (event === 'test-annotation') {
        const annotation = data?.annotation
        assert(annotation && entity.type === 'test')
        await this.vitest.report('onTestCaseAnnotate', entity, annotation)
      }
    }
  }

  private async resolveTestAttachment(
    test: TestCase,
    attachment: TestAttachment | undefined,
    filename?: string,
  ): Promise<TestAttachment | undefined> {
    const project = test.project
    if (!attachment) {
      return attachment
    }
    const path = attachment.path
    if (path && !path.startsWith('http://') && !path.startsWith('https://')) {
      const currentPath = resolve(project.config.root, path)
      const hash = createHash('sha1').update(currentPath).digest('hex')
      const suffix = this.getProjectSuffix(project, currentPath)
      const newPath = resolve(
        project.config.attachmentsDir,
        filename
          ? limitFileName(sanitizeFilePath(filename), `-${hash}${suffix}${extname(currentPath)}`)
          : `${hash}${suffix}${extname(currentPath)}`,
      )
      if (!existsSync(project.config.attachmentsDir)) {
        await mkdir(project.config.attachmentsDir, { recursive: true })
      }
      await copyFile(currentPath, newPath)

      attachment.path = newPath
      const contentType = attachment.contentType ?? mime.getType(basename(currentPath))
      attachment.contentType = contentType || undefined
    }
    return attachment
  }

  // the copies of a file that other projects attach get the project name,
  // so each project keeps its own copy
  private getProjectSuffix(project: TestProject, path: string): string {
    const firstProject = this.attachmentProjects.get(path)
    if (firstProject === undefined) {
      this.attachmentProjects.set(path, project.name)
      return ''
    }
    if (firstProject === project.name) {
      return ''
    }
    const pair = `${firstProject}\0${project.name}`
    if (!this.warnedProjectPairs.has(pair)) {
      this.warnedProjectPairs.add(pair)
      this.vitest.logger.warn(
        withLabel(
          'yellow',
          'Vitest',
          `The projects "${firstProject}" and "${project.name}" attach the same file "${relative(this.vitest.config.root, path)}", so they can overwrite each other's file. Save the file to a different path in each project.`,
        ),
      )
    }
    return `-${sanitizeFilePath(project.name)}`
  }

  private async reportChildren(children: TestCollection) {
    for (const child of children) {
      if (child.type === 'test') {
        await this.vitest.report('onTestCaseReady', child)
        await this.vitest.report('onTestCaseResult', child)
      } else {
        await this.vitest.report('onTestSuiteReady', child)
        await this.reportChildren(child.children)
        await this.vitest.report('onTestSuiteResult', child)
      }
    }
  }
}
