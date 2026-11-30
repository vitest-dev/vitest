import type { VitestTransport } from '../../runtime/moduleRunner/moduleTransport'
import type { WorkerRPC } from '../../types/worker'
import { ModuleRunner } from 'vite/module-runner'
import { getCachedVitestImport } from '../../runtime/moduleRunner/cachedResolver'
import { VitestEvaluatedModules } from '../../runtime/moduleRunner/evaluatedModules'
import { LoaderEvaluator } from '../../runtime/moduleRunner/moduleLoader/evaluator'
import { ModuleLoader } from '../../runtime/moduleRunner/moduleLoader/loader'
import { ModuleRecords } from '../../runtime/moduleRunner/moduleLoader/records'
import { createNodeImportMeta } from '../../runtime/moduleRunner/moduleRunner'
import { closeModuleGraph } from '../../runtime/moduleRunner/utils'

/**
 * With `experimental.lazyImports`, the modules of the `__vitest__` environment are linked.
 */
export class LinkedEnvironmentModuleRunner extends ModuleRunner {
  private loader: ModuleLoader
  private records: ModuleRecords

  constructor(root: string, rpc: WorkerRPC, transport: VitestTransport) {
    const evaluatedModules = new VitestEvaluatedModules()
    const evaluator = new LoaderEvaluator()
    super(
      { hmr: false, sourcemapInterceptor: 'prepareStackTrace', transport, evaluatedModules },
      evaluator,
    )
    this.records = new ModuleRecords((session) => closeModuleGraph(rpc, session))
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
