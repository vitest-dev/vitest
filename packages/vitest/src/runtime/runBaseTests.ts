import type { Environment } from '../types/environment'
import type { Traces } from '../utils/traces'
import type { SerializedConfig } from './config'
import type { TestModuleRunner } from './moduleRunner/testModuleRunner'
import type { FileSpecification } from './runner/types'
import { performance } from 'node:perf_hooks'
import { startCoverageInsideWorker, stopCoverageInsideWorker } from '../integrations/coverage'
import { resolveSnapshotEnvironment } from '../integrations/snapshot/environments/resolveSnapshotEnvironment'
import { vi } from '../integrations/vi'
import {
  collectDependencies,
  createPendingImportsError,
  getEvaluatedImports,
  getPendingImports,
  nativeImports,
} from '../utils/module-dependencies'
import { detectAsyncLeaks } from './detect-async-leaks'
import { closeInspector } from './inspector'
import { reportUnhandledError } from './moduleRunner/errorCatcher'
import { collectTests, startTests } from './runner/run'
import { resolveTestRunner } from './runners'
import { setupGlobalEnv } from './setup-node'
import { getWorkerState } from './utils'

// browser shouldn't call this!
export async function run(
  method: 'run' | 'collect',
  files: FileSpecification[],
  config: SerializedConfig,
  moduleRunner: TestModuleRunner,
  environment: Environment,
  traces: Traces,
): Promise<void> {
  const workerState = getWorkerState()

  const [testRunner] = await Promise.all([
    traces.$('vitest.runtime.runner', () => resolveTestRunner(config, moduleRunner, traces)),
    traces.$('vitest.runtime.global_env', () => setupGlobalEnv(config, environment)),
    traces.$('vitest.runtime.coverage.start', () =>
      startCoverageInsideWorker(config.coverage, moduleRunner, { isolate: config.isolate }),
    ),
    traces.$('vitest.runtime.snapshot.environment', async () => {
      if (!workerState.config.snapshotOptions.snapshotEnvironment) {
        workerState.config.snapshotOptions.snapshotEnvironment = await resolveSnapshotEnvironment(
          config,
          moduleRunner,
        )
      }
    }),
  ])

  let isCancelled = false
  const offCancel = workerState.onCancel((reason) => {
    isCancelled = true
    closeInspector(config)
    testRunner.cancel?.(reason)
  })

  workerState.durations.prepare = performance.now() - workerState.durations.prepare
  // modules loaded before the first file are shared by every file in this worker
  let dependencies = workerState.dependencies
  const preparedModules = new Set(dependencies)
  const getImports =
    config.experimental.viteModuleRunner === false
      ? nativeImports.getImports
      : getEvaluatedImports(workerState.evaluatedModules)
  try {
    await traces.$(`vitest.test.runner.${method}`, async () => {
      for (const file of files) {
        if (isCancelled) {
          break
        }

        workerState.filepath = file.filepath
        dependencies?.clear()

        if (method === 'run') {
          const collectAsyncLeaks = config.detectAsyncLeaks
            ? detectAsyncLeaks(file.filepath, workerState.ctx.projectName)
            : undefined

          const state = await traces.$(
            `vitest.test.runner.${method}.module`,
            { attributes: { 'code.file.path': file.filepath } },
            // return only the state, a finished file must not stay in memory
            async () => (await startTests([file], testRunner))[0].result?.state,
          )

          if (config.experimental.recordDependencies) {
            const pending = dependencies && getPendingImports(workerState, dependencies)
            if (pending?.length) {
              // the rest of these imports would be recorded for the next file
              dependencies = workerState.dependencies = undefined
              // a test that timed out or was cancelled can stop while it awaits an import
              if (!isCancelled && state !== 'fail') {
                reportUnhandledError(
                  workerState,
                  createPendingImportsError(config.root, file.filepath, pending),
                  'Unhandled Error',
                )
              }
            }
            // a file interrupted while it loads keeps its previous record
            if (dependencies || !isCancelled) {
              workerState.rpc.onTestModuleDependencies(
                file.filepath,
                dependencies && collectDependencies(getImports, preparedModules, dependencies),
              )
            }
          }

          const leaks = await collectAsyncLeaks?.()

          if (leaks?.length) {
            workerState.rpc.onAsyncLeaks(leaks)
          }
        } else {
          await traces.$(
            `vitest.test.runner.${method}.module`,
            { attributes: { 'code.file.path': file.filepath } },
            () => collectTests([file], testRunner),
          )
        }

        // reset after tests, because user might call `vi.setConfig` in setupFile
        vi.resetConfig()
        // mocks should not affect different files
        try {
          vi.restoreAllMocks()
        } catch (error) {
          reportUnhandledError(workerState, error, 'Unhandled Error')
        }
        moduleRunner.mocker?.reset()
      }
    })
  } finally {
    offCancel()
  }

  await traces.$('vitest.runtime.coverage.stop', () =>
    stopCoverageInsideWorker(config.coverage, moduleRunner, { isolate: config.isolate }),
  )
}
