import type { SnapshotResult } from '@vitest/snapshot'
import type { FetchFunctionOptions, FetchResult } from 'vite/module-runner'
import type {
  BaselineData,
  CancelReason,
  File,
  TaskEventPack,
  TaskResultPack,
  TestArtifact,
  TestBenchmark,
} from '../runtime/runner/types'
import type { OTELCarrier } from '../utils/traces'
import type {
  AfterSuiteRunMeta,
  AsyncLeak,
  FetchCachedFileSystemResult,
  ResolveFunctionResult,
  UserConsoleLog,
  VitestFetchResult,
} from './general'
import type { FetchModuleGraphOptions, LinkedModuleGraph } from './linker'

export interface RuntimeRPC {
  fetch: (
    id: string,
    importer: string | undefined,
    environment: string,
    options?: FetchFunctionOptions,
    otelCarrier?: OTELCarrier,
  ) => Promise<VitestFetchResult | FetchCachedFileSystemResult>
  resolve: (
    id: string,
    importer: string | undefined,
    environment: string,
  ) => Promise<ResolveFunctionResult | null>
  /**
   * Returns the modules of the given test files' import graphs that the server
   * has already processed, so a fresh worker can load them from disk without
   * paying a `fetch` round-trip per module.
   */
  fetchWarmModules: (
    environment: string,
    files: string[],
  ) => Promise<Record<string, FetchResult | FetchCachedFileSystemResult>>
  /**
   * Transforms the import graphs of the given test files ahead of the
   * worker's own fetches. Fired by vm pool workers before their environment
   * setup, so the server transforms modules while the worker is busy
   * importing its environment package.
   */
  prewarmModuleGraph: (environment: string, files: string[]) => Promise<void>
  /**
   * Returns the static import graph of the module with the code of every
   * module in it, except the modules that the session has and their imports.
   */
  fetchModuleGraph: (
    url: string,
    importer: string | undefined,
    environment: string,
    options: FetchModuleGraphOptions,
  ) => Promise<LinkedModuleGraph>
  /**
   * Removes the modules that the server keeps for the session of a module loader.
   */
  closeModuleGraph: (session: string) => Promise<void>
  transform: (id: string) => Promise<{ code?: string }>

  onUserConsoleLog: (log: UserConsoleLog) => void
  onUnhandledError: (err: unknown, type: string) => void
  onAsyncLeaks: (leak: AsyncLeak[]) => void
  onTestModuleDependencies: (filepath: string, dependencies: string[]) => void
  onQueued: (file: File) => void
  onCollected: (files: File[]) => Promise<void>
  onAfterSuiteRun: (meta: AfterSuiteRunMeta) => void
  onTestBenchmark: (testId: string, bench: TestBenchmark) => void
  onTaskArtifactRecord: <Artifact extends TestArtifact>(
    testId: string,
    artifact: Artifact,
  ) => Promise<Artifact>
  onTaskUpdate: (pack: TaskResultPack[], events: TaskEventPack[]) => Promise<void>
  onCancel: (reason: CancelReason) => void
  // a test that asks is not counted, because its last update can already show it as failed
  getCountOfFailedTests: (excludedTestId?: string) => number

  snapshotSaved: (snapshot: SnapshotResult) => void
  resolveSnapshotPath: (testPath: string) => string

  readBenchmarkResult: (relativePath: string) => Promise<BaselineData | null>
  writeBenchmarkResult: (relativePath: string, data: BaselineData) => Promise<void>

  ensureModuleGraphEntry: (id: string, importer: string) => void
}

export interface RunnerRPC {
  onCancel: (reason: CancelReason) => void
}
