import type { TestModuleMocker } from '@vitest/mocker'
import type { EvaluatedModules } from 'vite/module-runner'
import type { ModuleExecutionInfo } from './moduleDebug'

/**
 * Loads modules with the classic, the linked or the native module runner.
 */
export interface TestModuleRunner {
  moduleExecutionInfo?: ModuleExecutionInfo
  mocker?: TestModuleMocker
  evaluatedModules: EvaluatedModules
  import: <T = any>(moduleId: string, options?: { invalidate?: boolean }) => Promise<T>
  close: () => Promise<void>
  isClosed: () => boolean
}
