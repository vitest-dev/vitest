import type { __TYPES } from 'vitest/runtime'
import { __INTERNAL } from 'vitest/runtime'

const { VitestModuleEvaluator, startVitestModuleRunner, VITEST_VM_CONTEXT_SYMBOL, getWorkerState } =
  __INTERNAL

export function startWebWorkerModuleRunner(
  context: Record<string, unknown>,
): Promise<__TYPES['WorkerModuleRunner']> {
  const state = getWorkerState()
  const mocker = (globalThis as any).__vitest_mocker__

  const compiledFunctionArgumentsNames = Object.keys(context)
  const compiledFunctionArgumentsValues = Object.values(context)
  compiledFunctionArgumentsNames.push('importScripts')
  compiledFunctionArgumentsValues.push(importScripts)

  const vm = (globalThis as any)[VITEST_VM_CONTEXT_SYMBOL]

  // the module loader of `experimental.syncModuleRunner` has its own evaluator, it gets `moduleScope`
  const evaluator = state.config.experimental.syncModuleRunner
    ? undefined
    : new VitestModuleEvaluator(
        {
          interopDefault: state.config.deps.interopDefault,
          injectCjsGlobals: state.config.injectCjsGlobals,
          moduleExecutionInfo: state.moduleExecutionInfo,
          getCurrentTestFilepath: () => state.filepath,
          compiledFunctionArgumentsNames,
          compiledFunctionArgumentsValues,
        },
        vm,
      )

  return startVitestModuleRunner({
    evaluator,
    moduleScope: { ...context, importScripts },
    evaluatedModules: state.evaluatedModules,
    mocker,
    state,
  })
}

function importScripts() {
  throw new Error(
    '[vitest] `importScripts` is not supported in Vite workers. Please, consider using `import` instead.',
  )
}
