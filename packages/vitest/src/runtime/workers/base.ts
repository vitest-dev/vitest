import type { TestModuleMocker } from '@vitest/mocker'
import type { Environment } from '../../types/environment'
import type { WorkerGlobalState, WorkerSetupContext } from '../../types/worker'
import type { DependencyRecorder } from '../dependencies/recorder'
import type { ContextModuleRunnerOptions } from '../moduleRunner/startVitestModuleRunner'
import type { TestModuleRunner } from '../moduleRunner/testModuleRunner'
import { runInThisContext } from 'node:vm'
import * as spyModule from '@vitest/spy'
import { setupChaiConfig } from '../../integrations/chai/config'
import { loadEnvironment } from '../../integrations/env/loader'
import { nativeImports } from '../../utils/module-dependencies'
import { Traces } from '../../utils/traces'
import { setupDependencyRecorder } from '../dependencies/setup'
import { emitModuleRunner } from '../listeners'
import { listenForErrors } from '../moduleRunner/errorCatcher'
import { VitestEvaluatedModules } from '../moduleRunner/evaluatedModules'
import { createNodeImportMeta } from '../moduleRunner/moduleRunner'
import { startVitestModuleRunner } from '../moduleRunner/startVitestModuleRunner'
import { run } from '../runBaseTests'
import { setupEnv } from '../setup-common'
import { getSafeWorkerState, provideWorkerState } from '../utils'

let _moduleRunner: TestModuleRunner

const evaluatedModules = new VitestEvaluatedModules()
const moduleExecutionInfo = new Map()

async function startModuleRunner(options: ContextModuleRunnerOptions): Promise<TestModuleRunner> {
  if (_moduleRunner) {
    return _moduleRunner
  }

  const state = () => getSafeWorkerState() || options.state

  process.exit = (code = process.exitCode || 0): never => {
    const filepath = state().filepath
    throw new Error(
      `process.exit unexpectedly called with "${code}"${filepath ? ` (test file: ${filepath})` : ''}`,
    )
  }

  listenForErrors(state)

  if (options.state.config.experimental.viteModuleRunner === false) {
    const root = options.state.config.root
    let mocker: TestModuleMocker | undefined
    if (options.state.config.experimental.nodeLoader !== false) {
      // this additionally imports acorn/magic-string
      const { NativeModuleMocker } = await import('../moduleRunner/nativeModuleMocker')
      mocker = new NativeModuleMocker({
        async resolveId(id, importer) {
          // TODO: use import.meta.resolve instead
          return state().rpc.resolve(id, importer, '__vitest__')
        },
        root,
        moduleDirectories: state().config.deps.moduleDirectories || ['/node_modules/'],
        traces: options.traces || new Traces({ enabled: false }),
        getCurrentTestFilepath() {
          return state().filepath
        },
        spyModule,
      })
    }
    // imported lazily (pulls in `local-pkg`) so it stays out of the default
    // worker startup graph; only the `viteModuleRunner: false` path needs it
    const { NativeModuleRunner } = await import('../../utils/nativeModuleRunner')
    _moduleRunner = new NativeModuleRunner(root, mocker)
    return _moduleRunner
  }

  _moduleRunner = startVitestModuleRunner(options)
  return _moduleRunner
}

let _currentEnvironment!: Environment
let _environmentModules: Iterable<string> = []
let _environmentTime: number
// the files reported by the resolve hook are added here when the module runner is disabled
let _nativeDependencies: Set<string> | undefined
let _canRecordDependencies = true
let _dependencyRecorder: DependencyRecorder | undefined
let _environmentFiles: Iterable<string> = []

function recordNativeImport(url: string, parentURL: string): void {
  const file = nativeImports.record(url, parentURL)
  if (file) {
    _nativeDependencies?.add(file)
  }
}

/** @experimental */
export async function setupBaseEnvironment(
  context: WorkerSetupContext,
): Promise<() => Promise<void>> {
  if (context.config.experimental.viteModuleRunner === false) {
    const { setupNodeLoaderHooks } = await import('./native')
    const recordDependencies = context.config.experimental.recordDependencies
    _canRecordDependencies = await setupNodeLoaderHooks(
      context,
      recordDependencies ? recordNativeImport : undefined,
    )
    // until the tests start, the imports belong to the environment
    _nativeDependencies = recordDependencies ? new Set() : undefined
  }

  if (context.config.experimental.recordDependencies) {
    _dependencyRecorder = await setupDependencyRecorder(context.config)
  }

  const startTime = performance.now()
  const {
    environment: { name: environmentName, options: environmentOptions },
    rpc,
    config,
  } = context

  setupEnv(config.env, context.metaEnv)

  const otel = context.traces

  const { environment, loader } = await loadEnvironment(
    environmentName,
    config.root,
    rpc,
    otel,
    context.config.experimental.viteModuleRunner,
  )
  _currentEnvironment = environment
  _environmentModules = loader
    ? Array.from(loader.evaluatedModules.idToModuleMap.keys())
    : (_nativeDependencies ?? [])
  const env = await otel.$(
    'vitest.runtime.environment.setup',
    {
      attributes: {
        'vitest.environment': environment.name,
        'vitest.environment.vite_environment': environment.viteEnvironment || environment.name,
      },
    },
    () => environment.setup(globalThis, environmentOptions || config.environmentOptions || {}),
  )

  _environmentTime = performance.now() - startTime
  _environmentFiles = _dependencyRecorder?.files ?? []

  if (config.chaiConfig) {
    setupChaiConfig(config.chaiConfig)
  }

  return async () => {
    await otel.$('vitest.runtime.environment.teardown', () => env.teardown(globalThis))
    await loader?.close()
  }
}

/** @experimental */
export async function runBaseTests(
  method: 'run' | 'collect',
  state: WorkerGlobalState,
  traces: Traces,
): Promise<void> {
  const { ctx } = state
  state.environment = _currentEnvironment
  state.durations.environment = _environmentTime
  // state has new context, but we want to reuse existing ones
  state.evaluatedModules = evaluatedModules
  state.moduleExecutionInfo = moduleExecutionInfo
  if (!_canRecordDependencies) {
    // a test file without a record always runs
    state.dependencies = undefined
  }
  if (state.dependencies) {
    for (const id of [..._environmentModules, ..._environmentFiles]) {
      state.dependencies.add(id)
    }
    if (_dependencyRecorder) {
      _dependencyRecorder.files = state.dependencies
      state.dependencyRecorder = _dependencyRecorder
    }
  }
  if (_nativeDependencies) {
    _nativeDependencies = state.dependencies
  }

  provideWorkerState(globalThis, state)

  // we could load @vite/env, but it would take ~8ms, while this takes ~0,02ms
  if (state.config.serializedDefines) {
    try {
      runInThisContext(`(() =>{\n${state.config.serializedDefines}})()`, {
        lineOffset: 1,
        filename: 'virtual:load-defines.js',
      })
    } catch (error: any) {
      throw new Error(`Failed to load custom "defines": ${error.message}`)
    }
  }

  ctx.files.forEach((i) => {
    const filepath = i.filepath
    const modules = state.evaluatedModules.fileToModulesMap.get(filepath) || []
    modules.forEach((module) => {
      state.evaluatedModules.invalidateModule(module)
    })
  })

  const moduleRunner = await startModuleRunner({
    state,
    evaluatedModules: state.evaluatedModules,
    spyModule,
    createImportMeta: createNodeImportMeta,
    traces,
  })

  emitModuleRunner(moduleRunner as any)

  await run(method, ctx.files, ctx.config, moduleRunner, _currentEnvironment, traces)
}
