import type { EvaluatedModules } from 'vite/module-runner'
import type { ResolveFunctionResult } from '../../../types/general'
import type { LoaderExternal } from '../../../types/moduleLoader'
import type { GetterTracker } from '../../getter-tracker'
import type { CreateImportMeta } from '../moduleRunner'
import type { LoaderEvaluator } from './evaluator'
import type { FetchModuleGraph, ModuleGraph } from './graph'
import type { LoaderMocker } from './mocker'

export type { LoaderEvaluator }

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
