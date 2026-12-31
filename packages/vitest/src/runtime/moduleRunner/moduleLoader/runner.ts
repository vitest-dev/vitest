import type { EvaluatedModules } from 'vite/module-runner'
import type { ResolveFunctionResult } from '../../../types/general'
import type { LoaderExternal } from '../../../types/moduleLoader'
import type { WorkerGlobalState } from '../../../types/worker'
import type { ModuleExecutionInfo } from '../moduleDebug'
import type { ContextModuleRunnerOptions } from '../startVitestModuleRunner'
import type { TestModuleRunner } from '../testModuleRunner'
import type { FetchModuleGraph } from './graph'
import { ModuleRunner } from 'vite/module-runner'
import { Traces } from '../../../utils/traces'
import { isInspectorOpen } from '../../inspector'
import { getSafeWorkerState } from '../../utils'
import { getCachedVitestImport } from '../cachedResolver'
import { VitestEvaluatedModules } from '../evaluatedModules'
import { LoaderEvaluator } from './evaluator'
import { ModuleGraph } from './graph'
import { ModuleLoader } from './loader'
import { LoaderMocker } from './mocker'
import { spyableNamespaces } from './namespaces'
import { StrictNamespaces } from './strictNamespaces'

export interface ModuleLoaderRunnerOptions<Mocker extends LoaderMocker | undefined> {
  loader: ModuleLoader
  // runs the modules that this runner imports first
  evaluator: LoaderEvaluator
  evaluatedModules: EvaluatedModules
  mocker: Mocker
  // the url of the module for an id that is not resolved
  resolveUrl?: (id: string) => Promise<string>
  moduleExecutionInfo?: ModuleExecutionInfo
  onClose?: () => void
}

/**
 * Imports modules with the module loader. Vite's runner gives only the stack traces
 * with source maps and the `close` state, it does not fetch or run modules.
 */
export class ModuleLoaderRunner<Mocker extends LoaderMocker | undefined = undefined>
  extends ModuleRunner
  implements TestModuleRunner
{
  public mocker: Mocker
  public moduleExecutionInfo?: ModuleExecutionInfo

  constructor(private loaderOptions: ModuleLoaderRunnerOptions<Mocker>) {
    super(
      {
        hmr: false,
        sourcemapInterceptor: 'prepareStackTrace',
        evaluatedModules: loaderOptions.evaluatedModules,
        transport: {
          invoke() {
            throw new Error('[vitest] The module loader does not fetch modules one by one.')
          },
        },
      },
      loaderOptions.evaluator,
    )
    this.mocker = loaderOptions.mocker
    this.moduleExecutionInfo = loaderOptions.moduleExecutionInfo
  }

  public override async import(rawId: string, options?: { invalidate?: boolean }): Promise<any> {
    const { loader, evaluator, resolveUrl } = this.loaderOptions
    const url = resolveUrl ? await resolveUrl(rawId) : rawId
    if (options?.invalidate) {
      const module = this.evaluatedModules.getModuleByUrl(url)
      if (module?.evaluated) {
        this.evaluatedModules.invalidateModule(module)
      }
    }
    return loader.import(url, evaluator)
  }

  public override async close(): Promise<void> {
    await super.close()
    this.loaderOptions.onClose?.()
  }

  /** @internal */
  public _invalidateSubTreeById(ids: string[], invalidated: Set<string> = new Set()): void {
    for (const id of ids) {
      if (invalidated.has(id)) {
        continue
      }
      const node = this.evaluatedModules.getModuleById(id)
      if (!node) {
        continue
      }
      invalidated.add(id)
      const importers = Array.from(this.evaluatedModules.idToModuleMap)
        .filter(([, module]) => module.importers.has(id))
        .map(([key]) => key)
      if (importers.length) {
        this._invalidateSubTreeById(importers, invalidated)
      }
      this.evaluatedModules.invalidateModule(node)
    }
  }
}

export interface StandaloneRunnerOptions {
  fetchModuleGraph: FetchModuleGraph
  // the server removes the session of the module graph
  closeModuleGraph?: (session: string) => void
  resolveUrl?: (id: string) => Promise<string>
  // a debugger reads the source map from the code
  inlineSourceMap: boolean
  getVitestExternal?: (id: string) => LoaderExternal | null
}

/**
 * A runner with its own module graph and without mocks: the main process
 * and the loader of custom environments use it.
 */
export function createStandaloneRunner(options: StandaloneRunnerOptions): ModuleLoaderRunner {
  const evaluatedModules = new VitestEvaluatedModules()
  const evaluator = new LoaderEvaluator()
  const graph = new ModuleGraph(options.closeModuleGraph)
  const loader = new ModuleLoader({
    graph,
    evaluator,
    evaluatedModules,
    fetchModuleGraph: options.fetchModuleGraph,
    inlineSourceMap: () => options.inlineSourceMap,
    namespaces: spyableNamespaces,
    getVitestExternal: options.getVitestExternal,
  })
  return new ModuleLoaderRunner({
    loader,
    evaluator,
    evaluatedModules,
    mocker: undefined,
    resolveUrl: options.resolveUrl,
    onClose: () => graph.close(),
  })
}

// the runners of a worker (one for each vm context) share the modules that
// the server sent, the server keeps them until the worker stops
const workerGraphs = new Map<string, ModuleGraph>()

/**
 * The runner of the test files of a worker. A web worker of a test gets the mocker
 * of the test, so it shares the modules of the test.
 */
export function startModuleLoaderRunner(
  options: ContextModuleRunnerOptions,
): ModuleLoaderRunner<LoaderMocker> {
  const state = (): WorkerGlobalState => getSafeWorkerState() || options.state
  const rpc = () => state().rpc
  const environment = () => {
    const environment = state().environment
    return environment.viteEnvironment || environment.name
  }
  const vm =
    options.context && options.externalModulesExecutor
      ? { context: options.context, externalModulesExecutor: options.externalModulesExecutor }
      : undefined
  const evaluatedModules = options.evaluatedModules
  const { syncModuleRunner } = state().config.experimental
  const strict = syncModuleRunner !== false && syncModuleRunner.strict

  const evaluator = new LoaderEvaluator(
    {
      metaEnv: state().metaEnv,
      evaluatedModules,
      get moduleExecutionInfo() {
        return state().moduleExecutionInfo
      },
      get interopDefault() {
        return state().config.deps.interopDefault
      },
      getCurrentTestFilepath: () => state().filepath,
      getEnvironmentName: environment,
      scope: options.moduleScope,
      contextPromises: strict,
    },
    vm,
  )

  // setup files are re-evaluated before every test file, so a reused worker
  // resolves them and their `vi.mock` paths again each time
  const resolvedIds = new Map<
    string,
    ResolveFunctionResult | null | Promise<ResolveFunctionResult | null>
  >()
  const resolveId = (id: string, importer?: string) => {
    const key = `${environment()}\0${importer ?? ''}\0${id}`
    const known = resolvedIds.get(key)
    if (known !== undefined) {
      return Promise.resolve(known)
    }
    const resolved = rpc().resolve(id, importer, environment())
    resolvedIds.set(key, resolved)
    resolved.then(
      (value) => resolvedIds.set(key, value),
      () => resolvedIds.delete(key),
    )
    return resolved
  }
  const getVitestExternal = (id: string) => getCachedVitestImport(id, state().config.root)

  // in vm pools, the web worker runs another copy of Vitest, so the class is not the same
  let mocker = options.mocker && 'loader' in options.mocker ? options.mocker : undefined
  if (!mocker) {
    mocker = new LoaderMocker({
      spyModule: options.spyModule,
      context: vm?.context,
      traces: options.traces || new Traces({ enabled: false }),
      resolveId,
      evaluatedModules,
      getVitestExternal,
      getResolvedId(id, importer) {
        const resolved = resolvedIds.get(`${environment()}\0${importer ?? ''}\0${id}`)
        return resolved instanceof Promise ? undefined : resolved
      },
      get root() {
        return state().config.root
      },
      get moduleDirectories() {
        return state().config.deps.moduleDirectories || []
      },
      getCurrentTestFilepath: () => state().filepath,
    })
    const name = environment()
    let graph = workerGraphs.get(name)
    if (!graph) {
      graph = new ModuleGraph()
      workerGraphs.set(name, graph)
    }
    // Wall time the worker spends blocked on server round-trips, measured as the
    // union of in-flight intervals
    let fetchesInflight = 0
    let fetchesBusyStart = 0
    const fetchModuleGraph: FetchModuleGraph = async (url, importer, request) => {
      if (fetchesInflight++ === 0) {
        fetchesBusyStart = performance.now()
      }
      try {
        return await rpc().fetchModuleGraph(url, importer, environment(), {
          ...request,
          testFile: state().filepath,
        })
      } finally {
        if (--fetchesInflight === 0) {
          state().durations.fetch += performance.now() - fetchesBusyStart
        }
      }
    }
    mocker.loader = new ModuleLoader({
      graph,
      evaluator,
      evaluatedModules,
      fetchModuleGraph,
      // a debugger attached to the main process can attach to worker threads too
      inlineSourceMap: () => state().config.inspector.openInMainProcess || isInspectorOpen(),
      mocks: mocker,
      namespaces: strict ? new StrictNamespaces() : spyableNamespaces,
      getVitestExternal,
      tracking: {
        resolvingModules: () => state().resolvingModules,
        dependencies: () => state().dependencies,
      },
      getterTracker: () => state().getterTracker,
      compileReexports: () => state().config.coverage.enabled,
    })
  }

  if (vm) {
    vm.context.__vitest_mocker__ = mocker
  } else {
    Object.defineProperty(globalThis, '__vitest_mocker__', {
      configurable: true,
      writable: true,
      value: mocker,
    })
  }

  return new ModuleLoaderRunner({
    loader: mocker.loader,
    evaluator,
    evaluatedModules,
    mocker,
    moduleExecutionInfo: state().moduleExecutionInfo,
    resolveUrl: async (id) => (await resolveId(id))?.url ?? id,
  })
}
