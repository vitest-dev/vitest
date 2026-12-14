import type { TestModuleMocker } from '@vitest/mocker'
import type { EvaluatedModules } from 'vite/module-runner'
import type { ModuleExecutionInfo } from './moduleDebug'

export interface TestModuleRunner {
  moduleExecutionInfo?: ModuleExecutionInfo
  mocker?: TestModuleMocker
  evaluatedModules: EvaluatedModules
  import: <T = any>(moduleId: string, options?: { invalidate?: boolean }) => Promise<T>
  close: () => Promise<void>
  isClosed: () => boolean
}
