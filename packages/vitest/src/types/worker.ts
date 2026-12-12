import type { BirpcReturn } from 'birpc'
import type { EvaluatedModules } from 'vite/module-runner'
import type { SerializedConfig } from '../runtime/config'
import type { GetterTracker } from '../runtime/getter-tracker'
import type { CurrentContextStore } from '../runtime/runner/test-state'
import type { CancelReason, FileSpecification, Task, Test } from '../runtime/runner/types'
import type { Traces } from '../utils/traces'
import type { Environment } from './environment'
import type { RunnerRPC, RuntimeRPC } from './rpc'

export type WorkerRPC = BirpcReturn<RuntimeRPC, RunnerRPC>

export interface ContextTestEnvironment {
  name: string
  options: Record<string, any> | null
}

export interface WorkerTestEnvironment {
  name: string
  options: Record<string, any> | null
}

export type TestExecutionMethod = 'run' | 'collect'

export interface WorkerExecuteContext {
  files: FileSpecification[]
  providedContext: Record<string, any>
  invalidates?: string[]
  environment: ContextTestEnvironment

  /** Exposed to test runner as `VITEST_WORKER_ID`. Value is unique per each isolated worker. */
  workerId: number
}

export interface MetaEnv {
  [key: string]: any
  BASE_URL: string
  MODE: string
  DEV: boolean
  PROD: boolean
  SSR: boolean
}

export interface ContextRPC {
  pool: string
  config: SerializedConfig
  projectName: string
  environment: WorkerTestEnvironment
  rpc: WorkerRPC
  metaEnv: MetaEnv
  files: FileSpecification[]
  providedContext: Record<string, any>
  invalidates?: string[]

  /** Exposed to test runner as `VITEST_WORKER_ID`. Value is unique per each isolated worker. */
  workerId: number
  concurrencyId: number
}

export interface WorkerSetupContext {
  environment: WorkerTestEnvironment
  pool: string
  config: SerializedConfig
  projectName: string
  rpc: WorkerRPC
  metaEnv: MetaEnv
  /**
   * @internal
   */
  traces: Traces
}

export interface WorkerGlobalState {
  ctx: ContextRPC
  config: SerializedConfig
  rpc: WorkerRPC
  current?: Task
  filepath?: string
  metaEnv: MetaEnv
  metaDefines?: Record<string, any>
  environment: Environment
  evaluatedModules: EvaluatedModules
  resolvingModules: Set<string>
  moduleExecutionInfo: Map<string, any>
  currentContext?: CurrentContextStore
  /**
   * vm pools load the runner modules twice, so the console reads the attempt through the worker state,
   * which both copies share, to see the same attempts as the runner
   * @internal
   */
  getCurrentAttempt?: (test: Test) => { retryIndex: number; repeatIndex: number } | undefined
  /**
   * Module ids and file paths loaded by the current test file. Only set when
   * `experimental.recordDependencies` is enabled.
   */
  dependencies?: Set<string>
  /**
   * Fetches and evaluations the module runner has in flight. Only set when
   * `experimental.recordDependencies` is enabled.
   */
  pendingImports?: Set<Promise<unknown>>
  getterTracker?: GetterTracker
  onCancel: (listener: (reason: CancelReason) => unknown) => () => void
  onCleanup: (listener: () => unknown) => void
  providedContext: Record<string, any>
  durations: {
    environment: number
    prepare: number
    /**
     * Wall time the worker spent blocked on module fetch requests to the
     * server, measured as the union of in-flight intervals.
     */
    fetch: number
  }
  onFilterStackTrace?: (trace: string) => string
}
