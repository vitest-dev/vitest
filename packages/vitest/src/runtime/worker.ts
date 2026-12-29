import type { ContextRPC, WorkerGlobalState } from '../types/worker'
import type { Traces } from '../utils/traces'
import type { VitestWorker } from './workers/types'
import { createStackString, parseStacktrace } from '@vitest/utils/source-map'
import { getCurrentContext } from './current-context'
import { GetterTracker } from './getter-tracker'
import { setupInspect } from './inspector'
import * as listeners from './listeners'
import { VitestEvaluatedModules } from './moduleRunner/evaluatedModules'
import { onCancel, rpcDone } from './rpc'
import { EnvironmentTeardownError } from './utils'

const resolvingModules = new Set<string>()

async function execute(
  method: 'run' | 'collect',
  context: ContextRPC,
  worker: VitestWorker,
  traces: Traces,
) {
  const ctx = withFileIsolation(context)
  const prepareStart = performance.now()

  const cleanups: (() => void | Promise<void>)[] = [setupInspect(ctx)]

  // RPC is used to communicate between worker (be it a thread worker or child process or a custom implementation) and the main thread
  const rpc = ctx.rpc

  try {
    // do not close the RPC channel so that we can get the error messages sent to the main thread
    cleanups.push(async () => {
      await Promise.all(
        rpc.$rejectPendingCalls(({ method, reject }) => {
          reject(
            new EnvironmentTeardownError(
              `[vitest-worker]: Closing rpc while "${method}" was pending`,
            ),
          )
        }),
      )
    })

    const state = {
      ctx,
      // here we create a new one, workers can reassign this if they need to keep it non-isolated
      evaluatedModules: new VitestEvaluatedModules(),
      resolvingModules,
      moduleExecutionInfo: new Map(),
      currentContext: getCurrentContext(),
      dependencies: ctx.config.experimental.recordDependencies ? new Set() : undefined,
      config: ctx.config,
      // this is set later by vm or base
      environment: null!,
      durations: {
        environment: 0,
        prepare: prepareStart,
        fetch: 0,
      },
      rpc,
      onCancel,
      onCleanup: listeners.onCleanup,
      providedContext: ctx.providedContext,
      onFilterStackTrace(stack) {
        return createStackString(parseStacktrace(stack))
      },
      metaEnv: ctx.metaEnv,
      getterTracker:
        ctx.config.benchmark.enabled && !ctx.config.benchmark.suppressExportGetterWarnings
          ? new GetterTracker()
          : undefined,
    } satisfies WorkerGlobalState

    const methodName = method === 'collect' ? 'collectTests' : 'runTests'

    if (!worker[methodName] || typeof worker[methodName] !== 'function') {
      throw new TypeError(
        `Test worker should expose "runTests" method. Received "${typeof worker.runTests}".`,
      )
    }

    await worker[methodName](state, traces)
  } finally {
    await rpcDone().catch(() => {})
    await Promise.all(cleanups.map((fn) => fn())).catch(() => {})
  }
}

function withFileIsolation(ctx: ContextRPC): ContextRPC {
  if (ctx.isolate == null || ctx.isolate === ctx.config.isolate) {
    return ctx
  }
  return { ...ctx, config: { ...ctx.config, isolate: ctx.isolate } }
}

export function run(ctx: ContextRPC, worker: VitestWorker, traces: Traces): Promise<void> {
  return execute('run', ctx, worker, traces)
}

export function collect(ctx: ContextRPC, worker: VitestWorker, traces: Traces): Promise<void> {
  return execute('collect', ctx, worker, traces)
}

export async function teardown(): Promise<void> {
  await listeners.cleanup()
}
