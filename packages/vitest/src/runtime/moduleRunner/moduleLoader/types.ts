import type { EvaluatedModules } from 'vite/module-runner'
import type { LoaderExternal, LoaderReplaced } from '../../../types/moduleLoader'
import type { GetterTracker } from '../../getter-tracker'
import type { LoaderEvaluator } from './evaluator'
import type { FetchModuleGraph, ModuleGraph } from './graph'
import type { ModuleInstance } from './instance'
import type { ModuleNamespaces } from './namespaces'
import type { ImportTarget, ModuleRecord } from './record'

export type { LoaderEvaluator }

// `static`: a module reads the import synchronously
// `walk`: the imports of a module run before it, a pending factory can be awaited
// `dynamic`: `import()`, `root`: an evaluated module for `runner.import()`
export type RequestMode = 'static' | 'walk' | 'dynamic' | 'root'

/**
 * What the module loader asks the mocker. A runner without a mocker has no mocks.
 */
export interface LoaderMocks {
  // registers the `vi.mock` calls that are not registered yet
  resolvePending: () => Promise<void> | undefined
  // loads the modules that the mocks need, before the graph runs
  prepare: () => Promise<void>
  // the mock replaces the module of the url, so the module is not fetched
  getReplaced: (url: string, importer: string) => LoaderReplaced | undefined
  // the original of a module that a static mock replaced, if it is loaded
  getOriginal: (target: LoaderReplaced, importer: string) => ImportTarget | undefined
  // the records are in the graph of the loader from now on
  enter: (records: ModuleRecord[]) => void
  // the ids of the modules that an automock can read
  getAutomocked: () => Iterable<string>
  isMocked: (target: ImportTarget, specifier: string) => boolean
  // the imports of the module run in order before it, a factory can make an import wait
  ordersImports: (record: ModuleRecord) => boolean
  // what the import gets, `NOT_MOCKED` if it gets the module
  request: (
    importer: ModuleInstance | undefined,
    specifier: string,
    target: ImportTarget,
    mode: RequestMode,
  ) => unknown
  requestReplaced: (
    importer: ModuleInstance | undefined,
    target: LoaderReplaced,
    mode: RequestMode,
    eager: boolean,
    evaluator: LoaderEvaluator | undefined,
  ) => any
  // runs the factories of the mocks that the module imports
  runFactoriesOf: (instance: ModuleInstance) => Promise<void> | undefined
  // runs the factories of the mocks that modules of the graph did not read yet
  runPendingFactories: (waiter: ModuleInstance | undefined) => Promise<void> | undefined
  // the module (or its walk) waits for a factory that runs in the current async context
  isWaitingForFactory: (instance: ModuleInstance, walk?: boolean) => boolean
}

export interface ModuleLoaderOptions {
  // the modules that the server sent, other loaders of the worker can share them
  graph: ModuleGraph
  // runs the modules of runners that give no evaluator, and loads the externals
  evaluator: LoaderEvaluator
  // `resets` counts the `vi.resetModules` calls
  evaluatedModules: EvaluatedModules & { resets?: number }
  fetchModuleGraph: FetchModuleGraph
  inlineSourceMap?: () => boolean
  mocks?: LoaderMocks
  namespaces: ModuleNamespaces
  getVitestExternal?: (id: string) => LoaderExternal | null
  // the modules that are loading, and the modules that the current test file uses
  tracking?: {
    resolvingModules: () => Set<string>
    dependencies: () => Set<string> | undefined
  }
  // counts the reads of export getters in benchmark mode
  getterTracker?: () => GetterTracker | undefined
  // with coverage, the modules that only re-export run as code, so coverage reports them
  compileReexports?: () => boolean
}
