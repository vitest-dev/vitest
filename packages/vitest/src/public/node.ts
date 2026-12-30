import * as vite from 'vite'
import { Vitest } from '../node/core'

export const version: string = Vitest.version

export { isValidApiRequest } from '../api/check'
export { escapeTestName } from '../node/ast-collect'
export type { CacheKeyIdGenerator, CacheKeyIdGeneratorContext } from '../node/cache/fsModuleCache'
export type { CachedTestFileResult } from '../node/cache/results'
export { createCLI, parseCLI } from '../node/cli/cac'
export type { CliParseOptions } from '../node/cli/cac'
export type { CliOptions } from '../node/cli/cli-api'
export type {
  RandomLengthOptions,
  RandomManyOptions,
  RandomNumberOptions,
  RandomSource,
} from '@vitest/utils/random-source'
export { startVitest } from '../node/cli/cli-api'
export { PluginHarness } from '../node/config/pluginHarness'
export { resolveApiServerConfig } from '../node/config/resolveConfig'
export { resolveConfig } from '../node/config/resolveConfig'
export type {
  OnServerRestartHandler,
  OnTestsRerunHandler,
  Vitest,
  VitestOptions,
} from '../node/core'
export { BaseCoverageProvider } from '../node/coverage'
export { createVitest } from '../node/create'
export {
  BrowserConnectionError,
  GitNotFoundError,
  FilesNotFoundError as TestsNotFoundError,
} from '../node/errors'
export { Logger } from '../node/logger'
export { VitestPackageInstaller } from '../node/packageInstaller'
export { resolveFsAllow } from '../node/plugins/utils'
export type { ProcessPool } from '../node/pool'
export { getFilePoolName } from '../node/pool'
export { createMethodsRPC } from '../node/pools/rpc'
export type {
  ModuleDependency,
  ModulesResolver,
  VCSProvider,
  VCSProviderOptions,
} from '../node/vcs/vcs'
export { GitVCSProvider } from '../node/vcs/git'
export { MtimeVCSProvider } from '../node/vcs/mtime'
export type {
  PoolOptions,
  PoolRunnerInitializer,
  PoolTask,
  PoolWorker,
  WorkerRequest,
  WorkerResponse,
} from '../node/pools/types'
export { ForksPoolWorker } from '../node/pools/workers/forksWorker'
export { ThreadsPoolWorker } from '../node/pools/workers/threadsWorker'
export { TypecheckPoolWorker } from '../node/pools/workers/typecheckWorker'
export { VmForksPoolWorker } from '../node/pools/workers/vmForksWorker'
export { VmThreadsPoolWorker } from '../node/pools/workers/vmThreadsWorker'

export type { SerializedTestProject, TestProject } from '../node/project'
export {
  AgentReporter,
  DefaultReporter,
  DotReporter,
  GithubActionsReporter,
  HangingProcessReporter,
  JsonReporter,
  JUnitReporter,
  MinimalReporter,
  ReportersMap,
  TapFlatReporter,
  TapReporter,
  VerboseReporter,
} from '../node/reporters'
export type {
  BaseReporter,
  BuiltinReporterOptions,
  BuiltinReporters,
  FailedSeed,
  JsonAssertionResult,
  JsonTestResult,
  JsonTestResults,
  ReportedHookContext,
  Reporter,
  TestRunEndReason,
} from '../node/reporters'
export type { HTMLOptions } from '../node/reporters/html'
export type { JsonOptions } from '../node/reporters/json'

export type { JUnitOptions, SuiteNameTemplateVariables } from '../node/reporters/junit'
export type { Report } from '../node/reporters/report'
export type {
  ModuleDiagnostic,
  TaskOptions,
  TestAttempt,
  TestAttemptShrink,
  TestAttemptState,
  TestCase,
  TestCollection,
  TestDiagnostic,
  TestModule,
  TestModuleState,
  TestResult,
  TestResultFailed,
  TestResultPassed,
  TestResultPending,
  TestResultSkipped,
  TestShrinkProgress,
  TestState,
  TestSuite,
  TestSuiteState,
} from '../node/reporters/reported-tasks'
export { experimental_getRunnerTask } from '../node/reporters/reported-tasks'

export { BaseSequencer } from '../node/sequencers/BaseSequencer'
export type { TestSequencer, TestSequencerConstructor } from '../node/sequencers/types'
export { registerConsoleShortcuts } from '../node/stdin'
export type { TestSpecification, TestSpecificationOptions } from '../node/test-specification'
export type { BenchmarkUserOptions } from '../node/types/benchmark'

export type {
  _BrowserNames,
  BrowserBuiltinProvider,
  BrowserCommand,
  BrowserCommandContext,
  BrowserConfigOptions,
  BrowserInstanceOption,
  BrowserModuleMocker,
  BrowserOrchestrator,
  BrowserProvider,
  BrowserProviderCloseOptions,
  BrowserProviderOption,
  BrowserScript,
  BrowserServerContribution,
  BrowserServerFactory,
  BrowserServerState,
  BrowserServerStateSession,
  BrowserTraceViewOptions,
  CDPSession,
  ParentProjectBrowser,
  ProjectBrowser,
  ResolvedBrowserOptions,
  ToMatchScreenshotComparators,
  ToMatchScreenshotOptions,
} from '../node/types/browser'
export const createViteServer: typeof vite.createServer = vite.createServer
export type {
  ApiConfig,
  BuiltinEnvironment,
  CSSModuleScopeStrategy,
  DepsOptimizationOptions,
  EnvironmentOptions,
  InlineConfig,
  Pool,
  ProjectConfig,
  RecordDependenciesOptions,
  ResolvedConfig,
  ResolvedProjectConfig,
  ResolveSnapshotPathHandler,
  ResolveSnapshotPathHandlerContext,
  RuntimeConfig,
  SequenceHooks,
  SequenceSetupFiles,
  UserConfig as TestUserConfig,
  TypecheckConfig,
  UIOptions,
  UserWorkspaceConfig,
  VitestEnvironment,
  VitestRunMode,
} from '../node/types/config'
export type {
  BaseCoverageOptions,
  CoverageInstrumenter,
  CoverageIstanbulOptions,
  CoverageOptions,
  CoverageProvider,
  CoverageProviderModule,
  CoverageReporter,
  CoverageV8Options,
  CustomProviderOptions,
  InstrumenterOptions,
  ReportContext,
  ResolvedCoverageOptions,
} from '../node/types/coverage'

export type { VitestPluginContext } from '../node/types/plugin'
export type { TestRunResult } from '../node/types/tests'
export type { WorkerContext } from '../node/types/worker'
export { isFileServingAllowed } from '../node/vite'
export { createViteLogger } from '../node/viteLogger'
export type { WatcherTriggerPattern } from '../node/watcher'

export { distDir, rootDir } from '../paths'

export type {
  CollectLineNumbers as TypeCheckCollectLineNumbers,
  CollectLines as TypeCheckCollectLines,
  Context as TypeCheckContext,
  TscErrorInfo as TypeCheckErrorInfo,
  RawErrsMap as TypeCheckRawErrorsMap,
  RootAndTarget as TypeCheckRootAndTarget,
} from '../typecheck/types'
export type { TestExecutionMethod as TestExecutionType } from '../types/worker'
export { createDebugger } from '../utils/debugger'
export { generateFileHash } from '../utils/tasks'
export type {
  RunnerTask,
  RunnerTaskResult,
  RunnerTaskResultPack,
  RunnerTestCase,
  RunnerTestFile,
  RunnerTestSuite,
} from './index'
export type { SerializedError } from '@vitest/utils'
// Re-exported from Vitest's own bundled `tinyrainbow` instance. Vitest inlines
// `tinyrainbow` into its dist, so importing the package directly gives a different
// object than the one the reporters use; this export lets programmatic consumers
// (e.g. the test suite) disable ANSI colors on the instance Vitest actually renders
// with.
export { disableDefaultColors } from 'tinyrainbow'

export {
  esbuildVersion,
  isCSSRequest,
  isFileLoadingAllowed,
  parseAst,
  parseAstAsync,
  rollupVersion,
  version as viteVersion,
} from 'vite'

// rolldownVersion is exported only by rolldown-vite
export const rolldownVersion: string | undefined = (vite as any).rolldownVersion

export type * as Vite from 'vite'
