import type { DevEnvironment } from 'vite'
import type { ImportDuration } from '../../runtime/runner/types'
import type { Vitest } from '../core'
import type { TestProject } from '../project'
import type { TestSpecification } from '../test-specification'
import type { ModuleGraph } from './graph'
import { cleanUrl } from '@vitest/utils/helpers'
import { AffectedModulesResolver, getSpecificationViteEnvironment } from '../affected-modules'
import { getDisplayPath } from './utils'

/** A test can load the file only while it runs, so the next one is tried. */
const MAX_ATTEMPTS = 3

export interface Measurement {
  testFile: string
  /** The time it took to evaluate the module without its imports. */
  getTime: (id: string) => number | undefined
}

export interface MeasureTarget {
  project: TestProject
  environment: DevEnvironment
  /** Test files that are known to load the module. */
  recordedFiles?: string[]
}

type Timings = { error: string } | { durations: Record<string, ImportDuration> }

export class ImportMeasurer {
  private affected = new Map<string, Promise<TestSpecification[]>>()
  private timings = new Map<TestSpecification, Promise<Timings>>()

  constructor(
    private vitest: Vitest,
    private files: string[],
    private specs: TestSpecification[],
    private testFiles: string[] | undefined,
  ) {
    testFiles?.forEach((file) => {
      if (!specs.some((spec) => spec.moduleId === file)) {
        throw new Error(`Expected "--test" to receive a path to a test file, received "${file}".`)
      }
    })
  }

  async measure(
    file: string,
    target: MeasureTarget,
    graph: ModuleGraph,
  ): Promise<Measurement | { error: string }> {
    if (target.project.config.browser.enabled) {
      return { error: 'browser mode is not supported' }
    }
    const candidates = await this.getCandidates(file, target)
    let error = this.testFiles
      ? 'the test files passed to `--test` do not run in this project'
      : 'no test file loads it'
    for (const spec of candidates.slice(0, MAX_ATTEMPTS)) {
      const timings = await this.getTimings(spec, graph)
      if ('error' in timings) {
        error = `${getDisplayPath(target.project.config.root, spec.moduleId)} failed to load: ${timings.error}`
        continue
      }
      const getTime = createTimeGetter(timings.durations)
      if (getTime(file) != null) {
        return { testFile: spec.moduleId, getTime }
      }
      error = `${getDisplayPath(target.project.config.root, spec.moduleId)} does not load it before the tests run`
    }
    return { error }
  }

  private async getCandidates(
    file: string,
    { project, environment, recordedFiles }: MeasureTarget,
  ): Promise<TestSpecification[]> {
    const own = this.specs.filter((spec) => spec.project === project && spec.moduleId === file)
    if (own.length) {
      return own
    }
    const { testFiles } = this
    const specs = testFiles
      ? this.specs.filter((spec) => testFiles.includes(spec.moduleId))
      : recordedFiles
        ? this.specs.filter((spec) => recordedFiles.includes(spec.moduleId))
        : await this.getAffected(file)
    const matching: { spec: TestSpecification; covered: number }[] = []
    for (const spec of specs) {
      if (
        spec.project === project &&
        (await getSpecificationViteEnvironment(spec)) === environment
      ) {
        matching.push({ spec, covered: await this.countCovered(spec) })
      }
    }
    return matching.sort((a, b) => b.covered - a.covered).map(({ spec }) => spec)
  }

  // the more files a test loads, the fewer tests have to be imported
  private async countCovered(spec: TestSpecification): Promise<number> {
    if (this.files.length === 1 || this.testFiles) {
      return 0
    }
    const affected = await Promise.all(this.files.map((file) => this.getAffected(file)))
    return affected.filter((specs) => specs.includes(spec)).length
  }

  private getAffected(file: string): Promise<TestSpecification[]> {
    let affected = this.affected.get(file)
    if (!affected) {
      affected = new AffectedModulesResolver(this.vitest, this.specs).getAffectedSpecifications([
        file,
      ])
      this.affected.set(file, affected)
    }
    return affected
  }

  private getTimings(spec: TestSpecification, graph: ModuleGraph): Promise<Timings> {
    let timings = this.timings.get(spec)
    if (!timings) {
      timings = this.collectTimings(spec, graph)
      this.timings.set(spec, timings)
    }
    return timings
  }

  private async collectTimings(spec: TestSpecification, graph: ModuleGraph): Promise<Timings> {
    // a module waits for its imports to be transformed, so transform them before
    await graph.walk([...spec.project.config.setupFiles, spec.moduleId], new Set())
    const exitCode = process.exitCode
    const { testModules, unhandledErrors } = await this.vitest.collectTests([spec])
    process.exitCode = exitCode

    const task = testModules.find(
      (testModule) => testModule.moduleId === spec.moduleId && testModule.project === spec.project,
    )?.task
    const error = task?.result?.errors?.[0] ?? (unhandledErrors[0] as Error | undefined)
    if (error || !task?.importDurations) {
      return { error: error?.message ?? 'no import timings were reported' }
    }
    return { durations: task.importDurations }
  }
}

function createTimeGetter(timings: Record<string, ImportDuration>): Measurement['getTime'] {
  return (id) => {
    const duration = timings[id] ?? timings[cleanUrl(id)] ?? timings[`node:${id}`]
    return duration?.selfTime
  }
}
