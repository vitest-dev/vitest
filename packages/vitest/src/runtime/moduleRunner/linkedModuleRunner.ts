import type { LoaderEvaluator } from './moduleLoader/evaluator'
import type { FetchModuleGraph } from './moduleLoader/types'
import type { VitestMocker, VitestMockerOptions } from './moduleMocker'
import type { CreateImportMeta, VitestModuleRunnerOptions } from './moduleRunner'
import { getCachedVitestImport } from './cachedResolver'
import { VitestLinkedMocker } from './linkedMocker'
import { ModuleLoader } from './moduleLoader/loader'
import { ModuleRecords } from './moduleLoader/records'
import { VitestModuleRunner } from './moduleRunner'

// every runner of a linked environment imports the module loader from here, so it loads as one file
export { LoaderEvaluator } from './moduleLoader/evaluator'
export { ModuleLoader, ModuleRecords }

export interface VitestLinkedModuleRunnerOptions extends VitestModuleRunnerOptions {
  evaluator: LoaderEvaluator
  createImportMeta: CreateImportMeta
  fetchModuleGraph: FetchModuleGraph
  // the Vite environment of the modules
  environment: string
}

// the runners of a worker (one for each vm context) share the modules that
// the server sent, the server keeps them until the worker stops
const workerRecords = new Map<string, ModuleRecords>()

/**
 * Loads the static import graph of a module in one request and evaluates it
 * synchronously, a module without side effects runs only if the code uses its exports.
 */
export class VitestLinkedModuleRunner extends VitestModuleRunner {
  private loader: ModuleLoader
  private loaderEvaluator: LoaderEvaluator

  constructor(options: VitestLinkedModuleRunnerOptions) {
    super(options)
    this.loaderEvaluator = options.evaluator
    const mocker = this.mocker
    if (!isLinkedMocker(mocker)) {
      throw new TypeError('[vitest] "experimental.lazyImports" does not support a custom mocker.')
    }
    // a web worker gets the mocker of the test, so it shares the modules of the test
    if (!mocker.loader) {
      const state = options.getWorkerState
      let records = workerRecords.get(options.environment)
      if (!records) {
        records = new ModuleRecords()
        workerRecords.set(options.environment, records)
      }
      mocker.loader = new ModuleLoader({
        records,
        evaluator: options.evaluator,
        evaluatedModules: options.evaluatedModules,
        createImportMeta: options.createImportMeta,
        fetchModuleGraph: options.fetchModuleGraph,
        inlineSourceMap: () => !!options.transport.inlineSourceMap,
        mocks: mocker,
        getVitestExternal: (id) => getCachedVitestImport(id, state().config.root),
        tracking: {
          resolvingModules: () => state().resolvingModules,
          dependencies: () => state().dependencies,
        },
        getResolvedId: options.transport.getResolvedId,
        getterTracker: () => state().getterTracker,
        compileReexports: () => state().config.coverage.enabled,
      })
    }
    this.loader = mocker.loader
  }

  protected override createMocker(options: VitestMockerOptions): VitestLinkedMocker {
    return new VitestLinkedMocker(this, options)
  }

  public override async import(rawId: string, options?: { invalidate?: boolean }): Promise<any> {
    const resolved = await this.vitestOptions.transport.resolveId(rawId)
    const url = resolved ? resolved.url : rawId
    if (options?.invalidate) {
      const module = this.evaluatedModules.getModuleByUrl(url)
      if (module?.evaluated) {
        this.evaluatedModules.invalidateModule(module)
      }
    }
    return this.loader.import(url, this.loaderEvaluator)
  }
}

// in vm pools, the web worker runs another copy of Vitest
function isLinkedMocker(mocker: VitestMocker): mocker is VitestLinkedMocker {
  return 'resolvePendingMocks' in mocker
}
