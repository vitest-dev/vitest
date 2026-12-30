import type { Context } from 'node:vm'
import type { WorkerGlobalState, WorkerSetupContext } from '../../types/worker'
import type { Traces } from '../../utils/traces'
import type { ModuleInformation } from '../external-executor'
import { pathToFileURL } from 'node:url'
import v8 from 'node:v8'
import { isContext, runInContext } from 'node:vm'
import { resolve } from 'pathe'
import { loadEnvironment } from '../../integrations/env/loader'
import { distDir } from '../../paths'
import { getEnvironmentPackageName } from '../../utils/environments'
import { createCustomConsole } from '../console'
import { setupDependencyRecorder } from '../dependencies/setup'
import { ExternalModulesExecutor } from '../external-executor'
import { emitModuleRunner } from '../listeners'
import { listenForErrors } from '../moduleRunner/errorCatcher'
import { getDefaultRequestStubs } from '../moduleRunner/moduleEvaluator'
import { createNodeImportMeta } from '../moduleRunner/moduleRunner'
import {
  startVitestModuleRunner,
  VITEST_VM_CONTEXT_SYMBOL,
} from '../moduleRunner/startVitestModuleRunner'
import { setCurrentContextStore } from '../runner/test-state'
import { setupEnv } from '../setup-common'
import { provideWorkerState } from '../utils'
import { CodeCache } from '../vm/code-cache'
import { FileMap } from '../vm/file-map'
import { captureContextKeys, setActiveVmExecutor, stripDisposedContext } from '../vm/utils'

const entryFile = pathToFileURL(resolve(distDir, 'workers/runVmTests.js')).href

const fileMap = new FileMap()
const packageCache = new Map<string, string>()
const codeCache = new CodeCache()
const resolveCache = new Map<string, string>()
const moduleInfoCache = new Map<string, ModuleInformation>()
// an environment is loaded once per worker
const environmentFiles = new Set<string>()

export async function runVmTests(
  method: 'run' | 'collect',
  state: WorkerGlobalState,
  traces: Traces,
): Promise<void> {
  const { ctx, rpc } = state

  if (state.dependencies) {
    state.dependencyRecorder = await setupDependencyRecorder(ctx.config)
    if (state.dependencyRecorder) {
      state.dependencyRecorder.files = environmentFiles
    }
  }

  const beforeEnvironmentTime = performance.now()
  const { environment, loader } = await loadEnvironment(
    ctx.environment.name,
    ctx.config.root,
    rpc,
    traces,
    true,
  )
  state.environment = environment
  loader?.evaluatedModules.idToModuleMap.forEach((_, id) => state.dependencies?.add(id))

  // let the server transform this file's import graph while this worker is
  // busy setting up the environment (jsdom takes ~0.5s per worker) —
  // the server is otherwise idle during that window on a cold start.
  if (environment.prewarmModules !== false) {
    rpc
      .prewarmModuleGraph(
        environment.viteEnvironment || environment.name,
        ctx.files.map((file) => file.filepath),
      )
      .catch(() => {})
  }

  if (!environment.setupVM) {
    const envName = ctx.environment.name
    const packageId = envName[0] === '.' ? envName : getEnvironmentPackageName(envName)
    throw new TypeError(
      `Environment "${ctx.environment.name}" is not a valid environment. ` +
        `Path "${packageId}" doesn't support vm environment because it doesn't provide "setupVM" method.`,
    )
  }

  const vm = await traces.$(
    'vitest.runtime.environment.setup',
    {
      attributes: {
        'vitest.environment': environment.name,
        'vitest.environment.vite_environment': environment.viteEnvironment || environment.name,
      },
    },
    () => environment.setupVM!(ctx.environment.options || ctx.config.environmentOptions || {}),
  )

  state.durations.environment = performance.now() - beforeEnvironmentTime

  if (state.dependencies && state.dependencyRecorder) {
    for (const file of environmentFiles) {
      state.dependencies.add(file)
    }
    state.dependencyRecorder.files = state.dependencies
  }

  process.env.VITEST_VM_POOL = '1'

  if (!vm.getVmContext) {
    throw new TypeError(
      `Environment ${environment.name} doesn't provide "getVmContext" method. It should return a context created by "vm.createContext" method.`,
    )
  }

  const context: Context | null = vm.getVmContext()

  if (!isContext(context)) {
    throw new TypeError(
      `Environment ${environment.name} doesn't provide a valid context. It should be created by "vm.createContext" method.`,
    )
  }

  // this is unfortunately needed for our own dependencies
  // we need to find a way to not rely on this by default
  // because browser doesn't provide these globals
  context.process = process
  context.global = context
  // TODO: don't hardcode setImmediate in fake timers defaults
  context.setImmediate = setImmediate
  context.clearImmediate = clearImmediate

  // captured before vitest installs its own globals (worker state, console,
  // mocker, executor symbol): they reference the test file's module graph, so
  // the teardown strip must treat them as removable, not as pristine. The
  // globals above are kept, work a test file didn't await may still use them
  const initialContextKeys = captureContextKeys(context)

  provideWorkerState(context, state)

  if (traces.isEnabled()) {
    shareOpenTelemetryApi(context)
  }

  // install the store in this copy of test-state too, for the console and the error listeners
  if (state.currentContext) {
    setCurrentContextStore(state.currentContext)
  }

  context.console = state.config.disableConsoleIntercept ? console : createCustomConsole(state)

  const stubs = getDefaultRequestStubs(context)

  const externalModulesExecutor = new ExternalModulesExecutor({
    context,
    fileMap,
    codeCache,
    resolveCache,
    moduleInfoCache,
    packageCache,
    transform: rpc.transform,
    viteClientModule: stubs['/@vite/client'],
  })

  process.exit = (code = process.exitCode || 0): never => {
    const filepath = state.filepath
    throw new Error(
      `process.exit unexpectedly called with "${code}"${filepath ? ` (test file: ${filepath})` : ''}`,
    )
  }

  listenForErrors(() => state)

  const moduleRunner = startVitestModuleRunner({
    context,
    evaluatedModules: state.evaluatedModules,
    state,
    externalModulesExecutor,
    createImportMeta: createNodeImportMeta,
    traces,
  })

  emitModuleRunner(moduleRunner as any)

  Object.defineProperty(context, VITEST_VM_CONTEXT_SYMBOL, {
    value: {
      context,
      externalModulesExecutor,
    },
    configurable: true,
    enumerable: false,
    writable: false,
  })
  context.__vitest_mocker__ = moduleRunner.mocker

  setupEnv(ctx.config.env, state.metaEnv)

  if (ctx.config.serializedDefines) {
    try {
      runInContext(ctx.config.serializedDefines, context, {
        filename: 'virtual:load-defines.js',
      })
    } catch (error: any) {
      throw new Error(`Failed to load custom "defines": ${error.message}`)
    }
  }
  await moduleRunner.mocker.initializeSpyModule()

  const { run } = (await moduleRunner.import(entryFile)) as typeof import('../runVmTests')

  try {
    await run(method, ctx.files, ctx.config, moduleRunner, traces, () =>
      externalModulesExecutor.syncBuiltinESMExports(),
    )
  } finally {
    await traces.$('vitest.runtime.environment.teardown', () => vm.teardown?.())
    // unregisters the runner from Vite's `Error.prepareStackTrace` interceptor:
    // its module-level cache holds `evaluatedModules` of every runner it has
    // seen, which would otherwise keep each test file's entire module graph
    // (and with it the vm context) alive for the lifetime of the worker
    await moduleRunner.close()
    stripDisposedContext(context, initialContextKeys)
    setActiveVmExecutor(undefined)
  }
}

// lets `@opentelemetry/api` inside the context see the SDK registered by the worker.
// the global registry is documented, but its key is internal:
// https://github.com/open-telemetry/opentelemetry-js/tree/api/v1.10.0/api#version-compatibility
// https://github.com/open-telemetry/opentelemetry-js/blob/api/v1.10.0/api/src/internal/global-utils.ts#L16-L18
function shareOpenTelemetryApi(context: Context): void {
  for (const key of Object.getOwnPropertySymbols(globalThis)) {
    if (key.description?.startsWith('opentelemetry.js.api.')) {
      Object.defineProperty(context, key, {
        value: Reflect.get(globalThis, key),
        configurable: true,
        writable: true,
      })
    }
  }
}

export function setupVmWorker(context: WorkerSetupContext): void {
  if (context.config.experimental.viteModuleRunner === false) {
    throw new Error(
      `Pool "${context.pool}" cannot run with "experimental.viteModuleRunner: false". Please, use "threads" or "forks" instead.`,
    )
  }
  // V8's isolate-level compilation cache keeps evaluated `vm.SourceTextModule`s
  // (and everything their module state references) alive until a
  // memory-pressure GC clears the cache, which in practice means every test
  // file's world accumulates until the worker hits `vmMemoryLimit`. The
  // compiled-code caching the flag disables is already covered by the
  // worker's own script and code caches.
  v8.setFlagsFromString('--no-compilation-cache')
}
