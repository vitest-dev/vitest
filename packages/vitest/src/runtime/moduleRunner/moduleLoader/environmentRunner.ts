import type { WorkerRPC } from '../../../types/worker'
import type { VitestTransport } from '../moduleTransport'
import { ModuleRunner } from 'vite/module-runner'
import { getCachedVitestImport } from '../cachedResolver'
import { VitestEvaluatedModules } from '../evaluatedModules'
import { createNodeImportMeta } from '../moduleRunner'
import { closeModuleGraph } from '../utils'
import { LoaderEvaluator, ModuleLoader, ModuleGraph } from './runner'

/**
 * With `experimental.lazyImports`, the module loader runs the modules of the `__vitest__` environment.
 */
export class EnvironmentLoaderRunner extends ModuleRunner {
  private loader: ModuleLoader
  private records: ModuleGraph

  constructor(root: string, rpc: WorkerRPC, transport: VitestTransport) {
    const evaluatedModules = new VitestEvaluatedModules()
    const evaluator = new LoaderEvaluator()
    super(
      { hmr: false, sourcemapInterceptor: 'prepareStackTrace', transport, evaluatedModules },
      evaluator,
    )
    this.records = new ModuleGraph((session) => closeModuleGraph(rpc, session))
    this.loader = new ModuleLoader({
      records: this.records,
      evaluator,
      evaluatedModules,
      createImportMeta: createNodeImportMeta,
      fetchModuleGraph: (url, importer, request) =>
        rpc.fetchModuleGraph(url, importer, '__vitest__', request),
      inlineSourceMap: () => true,
      getVitestExternal: (id) => getCachedVitestImport(id, root),
    })
  }

  override import(url: string): Promise<any> {
    return this.loader.import(url)
  }

  override async close(): Promise<void> {
    await super.close()
    this.records.close()
  }
}
