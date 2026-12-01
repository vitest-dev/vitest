import type { EvaluatedModuleNode, EvaluatedModules } from 'vite/module-runner'
import type { ResolveFunctionResult } from '../../../types/general'
import type { LoaderExternal } from '../../../types/moduleLoader'
import type { GetterTracker } from '../../getter-tracker'
import type { CreateImportMeta } from '../moduleRunner'
import type { LoaderEvaluator } from './evaluator'
import type { FetchModuleGraph, ModuleGraph } from './graph'
import type { LoaderMocker } from './mocker'
import type { ModuleRecord } from './record'

export type { LoaderEvaluator }

export interface ModuleInstance {
  record: ModuleRecord
  node: EvaluatedModuleNode
  // the evaluator of the runner that requested the module first
  evaluator: LoaderEvaluator
  exports: Record<string, any>
  // the instances of the modules that this module imports, `vi.resetModules` starts a new map
  scope: Map<ModuleRecord, ModuleInstance>
  status: 'linked' | 'evaluating' | 'evaluated' | 'failed'
  error?: unknown
  promise?: Promise<Record<string, any>>
  walked: boolean
  walking?: boolean
  // the version of the selection that the walk saw
  walkVersion?: number
  // the async modules of the walk did not finish yet
  walkPromise?: Promise<Record<string, any>>
  // the module that requested the evaluation, it finds cycles of async modules
  parent?: ModuleInstance
  // a module with hoisted mocks checks its graph after the mocks register
  linkChecked?: boolean
  // the getters of the exports, if a read during the walk created the scope of the module
  getters?: Map<string, () => unknown>
  // runs the module after the scope was created
  resume?: () => void
  // the `export *` source of each name, if the names of the module are not known before it runs
  starSources?: Map<string, any>
  // the namespace of each `export *` by the index of its import, after its line ran.
  // The names of a lazy module link to it when they are read
  starNamespaces?: Map<number, Record<string, any>>
  ambiguousNames?: Set<string>
}

export type LoaderMocks = Pick<
  LoaderMocker,
  | 'addFactoryWaiter'
  | 'findMock'
  | 'findMockRedirect'
  | 'getMockExports'
  | 'getMockPath'
  | 'getRegisteredMocks'
  | 'hasRegisteredMocks'
  | 'isExternalPath'
  | 'isInFactory'
  | 'isResolvingMock'
  | 'isWaitingForFactory'
  | 'isWalkWaitingForFactory'
  | 'mockObject'
  | 'resolveFactory'
  | 'resolveId'
  | 'resolvePendingMocks'
>

export interface ModuleLoaderOptions {
  // the modules that the server sent, other loaders of the worker can share them
  graph: ModuleGraph
  // runs the modules of runners that give no evaluator, and loads the externals
  evaluator: LoaderEvaluator
  // `resets` counts the `vi.resetModules` calls
  evaluatedModules: EvaluatedModules & { resets?: number }
  createImportMeta: CreateImportMeta
  fetchModuleGraph: FetchModuleGraph
  inlineSourceMap?: () => boolean
  mocks?: LoaderMocks
  getVitestExternal?: (id: string) => LoaderExternal | null
  // the modules that are loading, and the modules that the current test file uses
  tracking?: {
    resolvingModules: () => Set<string>
    dependencies: () => Set<string> | undefined
  }
  getResolvedId?: (id: string, importer?: string) => ResolveFunctionResult | null | undefined
  // counts the reads of export getters in benchmark mode
  getterTracker?: () => GetterTracker | undefined
  // with coverage, the modules that only re-export run as code, so coverage reports them
  compileReexports?: () => boolean
}
