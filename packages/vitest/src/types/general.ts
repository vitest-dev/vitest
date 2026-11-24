import type { TestError } from '@vitest/utils'
import type { FetchResult } from 'vite/module-runner'

export type { ParsedStack, TestError } from '@vitest/utils'

export type ArgumentsType<T> = T extends (...args: infer U) => any ? U : never

export interface AfterSuiteRunMeta {
  coverage?: unknown
  testFiles: string[]
  environment: string
  projectName?: string
}

export interface UserConsoleLog {
  /**
   * The printed text.
   */
  content: string
  /**
   * The stack trace of the console call. Set only when `printConsoleTrace` is enabled.
   */
  origin?: string
  /**
   * Whether the log comes from browser mode.
   */
  browser?: boolean
  type: 'stdout' | 'stderr'
  /**
   * The id of the task that printed the log.
   */
  taskId?: string
  /**
   * Time in milliseconds when the log was printed.
   */
  time: number
  size: number
  /**
   * The zero-based retry index of the attempt that printed the log.
   */
  retryIndex?: number
  /**
   * The zero-based repeat index of the attempt that printed the log.
   */
  repeatIndex?: number
}

interface ModuleGraphModules {
  [id: string]: { external: boolean; imports: string[] }
}

export interface ModuleGraphData {
  modules: ModuleGraphModules
  roots: string[]
}

export interface SharedModuleGraphByProject {
  [projectName: string]: { [environmentName: string]: SharedModuleGraphData }
}

export interface SharedModuleGraphData {
  modules: ModuleGraphModules
  rootsByTestFile: { [testFile: string]: string[] }
}

export interface ProvidedContext {}

export interface ResolveFunctionResult {
  id: string
  file: string
  url: string
}

export type ModuleType = 'cjs' | 'esm'

export type VitestFetchResult = FetchResult & {
  moduleType?: ModuleType
  // the source map of `code` as a JSON string, `code` has no source map comment
  sourceMap?: string
}

export interface FetchCachedFileSystemResult {
  cached: true
  tmp: string
  id: string
  file: string | null
  url: string
  invalidate: boolean
  moduleType?: ModuleType
}

// These need to be compatible with Tinyrainbow's bg-colors, and CSS's background-color
export type LabelColor =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'

export interface AsyncLeak {
  filename: string
  projectName: string
  stack: string
  type: string
}

/**
 * A seed of a failed attempt that used `context.random` or `vi.useFakeRandom()`.
 * @experimental
 */
export interface FailedSeed {
  /** The seed, 16 hexadecimal digits. */
  seed: string
  /** The zero-based index of the repeat that ran the seed. */
  repeatIndex: number
  /** The index of the first error of the seed in `failureMessages`. */
  failureIndex?: number
  /** The runs of the seed: the failed run, and its replay or retries. */
  runs: number
  /** The runs that failed with the same error as the first run. */
  reproducedRuns: number
  /** A command that runs the test 1 time with this seed. */
  command: string
  /** The tape of the shrunk input, or of the entry in `seeds`. */
  tape?: string
  /** The smallest input as an entry of the `examples` option, if Vitest could print it. */
  example?: string
  /** The result of shrinking: a simpler input that fails in the same way. */
  shrink?: {
    /** The count of random values of the failed run. */
    initialValues: number
    /** The count of random values of the shrunk input. */
    values: number
    /** The count of shrinking runs. */
    runs: number
    /** How long shrinking took, in milliseconds. */
    duration: number
  }
}

export interface SeedDetail {
  key:
    | 'Failed'
    | 'Runs'
    | 'Seed'
    | 'Seeds'
    | 'Reproduced'
    | 'Shrunk'
    | 'Original'
    | 'Values'
    | 'Keep'
    | 'Tape'
    | 'Replay'
  // `Values` has one line for each random call
  value: string
  // a seed did not fail with the same error on every run
  warning?: boolean
  // the text that the copy button of the UI copies, if it is not the value
  copy?: string
}

export interface TestFailure {
  error: TestError
  details: SeedDetail[]
}

export interface TestFailureReport {
  // the errors of the test in the groups of the terminal
  failures: TestFailure[]
  failedSeeds: FailedSeed[]
}
