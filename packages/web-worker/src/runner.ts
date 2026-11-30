import type { __TYPES } from 'vitest/runtime'
import { __INTERNAL } from 'vitest/runtime'

const {
  VitestModuleEvaluator,
  startVitestModuleRunner,
  VITEST_VM_CONTEXT_SYMBOL,
  getWorkerState,
  createNodeImportMeta,
} = __INTERNAL

export function startWebWorkerModuleRunner(
  context: Record<string, unknown>,
): __TYPES['VitestModuleRunner'] {
  const state = getWorkerState()
  const mocker = (globalThis as any).__vitest_mocker__

  const compiledFunctionArgumentsNames = Object.keys(context)
  const compiledFunctionArgumentsValues = Object.values(context)
  compiledFunctionArgumentsNames.push('importScripts')
  compiledFunctionArgumentsValues.push(importScripts)

  const vm = (globalThis as any)[VITEST_VM_CONTEXT_SYMBOL]

  const evaluator = new VitestModuleEvaluator(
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
    createImportMeta: createNodeImportMeta,
  })
}

function importScripts() {
  throw new Error(
    '[vitest] `importScripts` is not supported in Vite workers. Please, consider using `import` instead.',
  )
}
