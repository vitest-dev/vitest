import type { EvaluatedModuleNode, EvaluatedModules } from 'vite/module-runner'
import type { ResolveFunctionResult } from '../../../types/general'
import type {
  LinkedDependency,
  LinkedExternal,
  LinkedModule,
  LinkedModuleGraph,
  LinkRequest,
} from '../../../types/linker'
import type { GetterTracker } from '../../getter-tracker'
import type { VitestLinkedMocker } from '../linkedMocker'
import type { CreateImportMeta } from '../moduleRunner'
import type { LoaderEvaluator } from './evaluator'
import type { ModuleRecords } from './records'

export type { LoaderEvaluator }

export interface ModuleRecord {
  module: LinkedModule
  dependencies: Map<string, LinkedDependency>
  // the static graph has a module with top-level `await` or an external that loads with `import()`
  async: boolean
  // like a deferred import, a module without top-level `await` can stay lazy
  // after the async modules of its graph run
  lazy: boolean
  // a lazy module that imports modules with side effects
  walk: boolean
  dynamicImports?: Map<string, LinkedDependency>
  knownNames?: boolean
  names?: string[]
  ambiguousNames?: Set<string>
  // the re-exported names of each import and the names in the import, `null` for its namespace
  reexports?: Map<string, [name: string, imported: string | null][]>
  source?: { code: string; sourceMap: string | undefined }
}

export interface ModuleInstance {
  record: ModuleRecord
  node: EvaluatedModuleNode
  // the evaluator of the runner that requested the module first
  evaluator: LoaderEvaluator
  exports: Record<string, any>
  // the instances of the modules that this module imports, `vi.resetModules` starts a new map
  scope: Map<string, ModuleInstance>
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
  // the namespace of each `export *` after its line ran, the names of a lazy module link to it when they are read
  starNamespaces?: Map<string, Record<string, any>>
  ambiguousNames?: Set<string>
}

export type FetchModuleGraph = (
  url: string,
  importer: string | undefined,
  options: LinkRequest,
) => Promise<LinkedModuleGraph>

export type LoaderMocks = Pick<
  VitestLinkedMocker,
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
  records: ModuleRecords
  // runs the modules of runners that give no evaluator, and loads the externals
  evaluator: LoaderEvaluator
  // `resets` counts the `vi.resetModules` calls
  evaluatedModules: EvaluatedModules & { resets?: number }
  createImportMeta: CreateImportMeta
  fetchModuleGraph: FetchModuleGraph
  inlineSourceMap?: () => boolean
  mocks?: LoaderMocks
  getVitestExternal?: (id: string) => LinkedExternal | null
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
