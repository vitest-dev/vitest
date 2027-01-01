import type vm from 'node:vm'
import type { EvaluatedModules, FetchResult } from 'vite/module-runner'
import type { FetchCachedFileSystemResult, ResolveFunctionResult } from '../../types/general'
import type { WorkerGlobalState } from '../../types/worker'
import type { Traces } from '../../utils/traces'
import type { ExternalModulesExecutor } from '../external-executor'
import type { LoaderMocker } from './moduleLoader/mocker'
import type { ModuleLoaderRunner } from './moduleLoader/runner'
import type { CreateImportMeta } from './moduleRunner'
import fs from 'node:fs'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../utils/modules'
import { splitSourceMap } from '../../utils/moduleSourceMap'
import { isInspectorOpen } from '../inspector'
import { getSafeWorkerState } from '../utils'
import { getCachedVitestImport } from './cachedResolver'
import { unwrapId, VitestModuleEvaluator } from './moduleEvaluator'
import { VitestMocker } from './moduleMocker'
import { VitestModuleRunner } from './moduleRunner'
import { injectQuery, removeQuery, toModuleNotFoundError } from './utils'

const { readFileSync } = fs

export const VITEST_VM_CONTEXT_SYMBOL: string = '__vitest_vm_context__'

export interface ContextModuleRunnerOptions {
  evaluatedModules: EvaluatedModules
  mocker?: VitestMocker | LoaderMocker
  evaluator?: VitestModuleEvaluator
  context?: vm.Context
  externalModulesExecutor?: ExternalModulesExecutor
  state: WorkerGlobalState
  /**
   * @internal
   */
  traces?: Traces // optional to keep backwards compat
  spyModule?: typeof import('@vitest/spy')
  createImportMeta?: CreateImportMeta
  // the variables of a web worker in the scope of each module, for the module loader
  moduleScope?: Record<string, unknown>
}

export type WorkerModuleRunner = VitestModuleRunner | ModuleLoaderRunner<LoaderMocker>

export async function startVitestModuleRunner(
  options: ContextModuleRunnerOptions,
): Promise<WorkerModuleRunner> {
  const state = getSafeWorkerState() || options.state
  if (state.config.experimental.syncModuleRunner) {
    // the module loader loads only with the flag
    const { startModuleLoaderRunner } = await import('./moduleLoader/runner')
    return startModuleLoaderRunner(options)
  }
  return startClassicModuleRunner(options)
}

const cwd = process.cwd()
const isWindows = process.platform === 'win32'

// vm pools fetch every module again for each test file, but the worker already reuses
// the module's compiled script (`vmInlineScriptCache`), so its text is read only once
const vmModuleFiles = new Map<string, ReturnType<typeof splitSourceMap>>()

function startClassicModuleRunner(options: ContextModuleRunnerOptions): VitestModuleRunner {
  const traces = options.traces
  const state = (): WorkerGlobalState => getSafeWorkerState() || options.state
  const rpc = () => state().rpc

  // Wall time the worker spends blocked on server round-trips, measured as the
  // union of in-flight intervals: sibling imports await fetches concurrently,
  // so summing individual call durations would overcount the blocked time.
  let fetchesInflight = 0
  let fetchesBusyStart = 0
  async function trackFetchTime<T>(fetchPromise: Promise<T>): Promise<T> {
    if (fetchesInflight++ === 0) {
      fetchesBusyStart = performance.now()
    }
    try {
      return await fetchPromise
    } finally {
      if (--fetchesInflight === 0) {
        state().durations.fetch += performance.now() - fetchesBusyStart
      }
    }
  }

  const environment = () => {
    const environment = state().environment
    return environment.viteEnvironment || environment.name
  }

  const vm =
    options.context && options.externalModulesExecutor
      ? {
          context: options.context,
          externalModulesExecutor: options.externalModulesExecutor,
        }
      : undefined

  const moduleFiles = vm ? vmModuleFiles : undefined

  const withModuleCode = (result: FetchCachedFileSystemResult) => {
    let content = moduleFiles?.get(result.tmp)
    if (!content) {
      content = splitSourceMap(readFileSync(result.tmp, 'utf-8'))
      moduleFiles?.set(result.tmp, content)
    }
    return { ...content, ...result }
  }

  // A fresh worker pays one sequential `fetch` round-trip per module in its
  // test files' import graphs, even when the server has already processed
  // them. So the module runner asks the server once for everything it has on
  // disk for its first run request, and answers those fetches locally. Modules
  // that only later files import are fetched one by one. Keeping the snapshot
  // for the runner's lifetime is safe because a worker doesn't outlive a run,
  // and the scheduled rerun picks up a file edited during a run.
  let warmModules:
    | Promise<Record<string, FetchResult | FetchCachedFileSystemResult> | null>
    | undefined

  function fetchWarmModules() {
    warmModules ??= rpc()
      .fetchWarmModules(
        environment(),
        state().ctx.files.map((file) => file.filepath),
      )
      // if the snapshot cannot be fetched, fall back to per-module fetches
      .catch(() => null)
    return warmModules
  }

  // setup files are re-evaluated before every test file, so a reused worker
  // resolves them and their `vi.mock` paths again each time
  const resolvedIds = new Map<
    string,
    ResolveFunctionResult | null | Promise<ResolveFunctionResult | null>
  >()

  async function resolveId(id: string, importer?: string) {
    const key = `${environment()}\0${importer ?? ''}\0${id}`
    if (resolvedIds.has(key)) {
      return resolvedIds.get(key)!
    }
    const resolved = rpc().resolve(id, importer, environment())
    resolvedIds.set(key, resolved)
    resolved.then(
      (value) => resolvedIds.set(key, value),
      () => resolvedIds.delete(key),
    )
    return resolved
  }

  const evaluator =
    options.evaluator ||
    new VitestModuleEvaluator(
      {
        traces,
        metaEnv: state().metaEnv,
        evaluatedModules: options.evaluatedModules,
        get moduleExecutionInfo() {
          return state().moduleExecutionInfo
        },
        get interopDefault() {
          return state().config.deps.interopDefault
        },
        get injectCjsGlobals() {
          return state().config.injectCjsGlobals
        },
        getCurrentTestFilepath: () => state().filepath,
        getEnvironmentName: environment,
        getterTracker: state().getterTracker,
      },
      vm,
    )

  const moduleRunner: VitestModuleRunner = new VitestModuleRunner({
    spyModule: options.spyModule,
    evaluatedModules: options.evaluatedModules,
    evaluator,
    traces,
    mocker: options.mocker && !('loader' in options.mocker) ? options.mocker : undefined,
    transport: {
      get inlineSourceMap() {
        // a debugger attached to the main process can attach to worker threads too
        return state().config.inspector.openInMainProcess || isInspectorOpen()
      },
      async fetchModule(id, importer, options) {
        const resolvingModules = state().resolvingModules

        if (isWindows) {
          if (id[1] === ':') {
            // The drive letter is different for whatever reason, we need to normalize it to CWD
            if (id[0] !== cwd[0] && id[0].toUpperCase() === cwd[0].toUpperCase()) {
              const isUpperCase = cwd[0].toUpperCase() === cwd[0]
              id = (isUpperCase ? id[0].toUpperCase() : id[0].toLowerCase()) + id.slice(1)
            }
            // always mark absolute windows paths, otherwise Vite will externalize it
            id = `/@id/${id}`
          }
        }

        const vitest = getCachedVitestImport(id, state().config.root)
        if (vitest) {
          return vitest
        }

        // strip _vitest_original query added by importActual so that
        // the plugin pipeline sees the original import id (e.g. virtual modules' load hook)
        const isImportActual = id.includes('_vitest_original')
        if (isImportActual) {
          id = removeQuery(id, '_vitest_original')
        }

        const rawId = unwrapId(id)
        resolvingModules.add(rawId)

        try {
          if (VitestMocker.pendingIds.length || moduleRunner.mocker.registeringMocks) {
            await moduleRunner.mocker.resolveMocks()
          }

          if (!isImportActual) {
            const resolvedMock = moduleRunner.mocker.getDependencyMockByUrl(id)
            if (resolvedMock?.type === 'manual' || resolvedMock?.type === 'redirect') {
              return {
                code: '',
                file: null,
                // each fetch replaces the meta of its node, so the placeholder needs its own id,
                // the query keeps the file of the original module for the recorded dependencies
                id: injectQuery(resolvedMock.id, '_vitest_mocked'),
                url: resolvedMock.url,
                invalidate: false,
                // the module node outlives the test file, so it must not keep the mock factory alive
                mockedModule: resolvedMock.id,
              }
            }
          }

          if (isBuiltin(rawId)) {
            return { externalize: rawId, type: 'builtin' }
          }

          if (isBrowserExternal(rawId)) {
            return { externalize: toBuiltin(rawId), type: 'builtin' }
          }

          // if module is invalidated, the worker will be recreated,
          // so cached is always true in a single worker
          if (!isImportActual && options?.cached) {
            return { cache: true }
          }

          // only dependency fetches consult the snapshot: by the time the
          // first dependency is requested, the entry file is transformed and
          // its import graph is connected on the server, so the snapshot
          // actually covers the file's transitive dependencies
          if (importer != null) {
            const warm = await trackFetchTime(fetchWarmModules())
            // the null prototype is not preserved by the IPC serialization, so
            // ids like "constructor" must not fall through to Object.prototype
            const warmResult =
              warm &&
              (Object.hasOwn(warm, id)
                ? warm[id]
                : Object.hasOwn(warm, rawId)
                  ? warm[rawId]
                  : undefined)
            if (warmResult) {
              if ('tmp' in warmResult) {
                try {
                  return withModuleCode(warmResult)
                } catch {
                  // the tmp file is gone — fall back to a live fetch
                }
              } else {
                return warmResult
              }
            }
          }

          const otelCarrier = traces?.getContextCarrier()
          const result = await trackFetchTime(
            rpc().fetch(id, importer, environment(), options, otelCarrier),
          )
          if ('cached' in result) {
            return withModuleCode(result)
          }
          return result
        } catch (cause: any) {
          throw toModuleNotFoundError(cause, id, importer)
        } finally {
          resolvingModules.delete(rawId)
        }
      },
      resolveId,
    },
    getWorkerState: state,
    vm,
    createImportMeta: options.createImportMeta,
    rolldownRuntime: state().config.bundledEnvironments?.includes(environment()),
  })

  return moduleRunner
}
