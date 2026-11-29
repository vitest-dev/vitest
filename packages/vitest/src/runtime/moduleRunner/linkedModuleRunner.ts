import type { FetchModuleGraph } from './moduleLinker'
import type { VitestMocker, VitestMockerOptions } from './moduleMocker'
import type { CreateImportMeta, VitestModuleRunnerOptions } from './moduleRunner'
import { getCachedVitestImport } from './cachedResolver'
import { VitestLinkedMocker } from './linkedMocker'
import { ModuleLinker } from './moduleLinker'
import { VitestModuleRunner } from './moduleRunner'

export interface VitestLinkedModuleRunnerOptions extends VitestModuleRunnerOptions {
  createImportMeta: CreateImportMeta
  fetchModuleGraph: FetchModuleGraph
  closeModuleGraph: (session: string) => void
}

/**
 * Loads the static import graph of a module in one request and evaluates it
 * synchronously, a module without side effects runs when its exports are read.
 */
export class VitestLinkedModuleRunner extends VitestModuleRunner {
  private linker: ModuleLinker
  private ownsLinker = false

  constructor(options: VitestLinkedModuleRunnerOptions) {
    super(options)
    const mocker = this.mocker
    if (!isLinkedMocker(mocker)) {
      throw new TypeError('[vitest] "experimental.lazyImports" does not support a custom mocker.')
    }
    // a web worker gets the mocker of the test, so it shares the modules of the test
    if (!mocker.linker) {
      const state = options.getWorkerState
      mocker.linker = new ModuleLinker({
        evaluator: options.evaluator,
        evaluatedModules: options.evaluatedModules,
        createImportMeta: options.createImportMeta,
        fetchModuleGraph: options.fetchModuleGraph,
        closeModuleGraph: options.closeModuleGraph,
        inlineSourceMap: () => !!options.transport.inlineSourceMap,
        mocks: mocker,
        getVitestExternal: (id) => getCachedVitestImport(id, state().config.root),
        tracking: {
          resolvingModules: () => state().resolvingModules,
          dependencies: () => state().dependencies,
        },
        getResolvedId: options.transport.getResolvedId,
      })
      this.ownsLinker = true
    }
    this.linker = mocker.linker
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
    return this.linker.import(url, this.vitestOptions.evaluator)
  }

  public override async close(): Promise<void> {
    await super.close()
    if (this.ownsLinker) {
      this.linker.close()
    }
  }
}

// in vm pools, the web worker runs another copy of Vitest
function isLinkedMocker(mocker: VitestMocker): mocker is VitestLinkedMocker {
  return 'resolvePendingMocks' in mocker
}
