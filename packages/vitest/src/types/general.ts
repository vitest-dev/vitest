import type { FetchResult } from 'vite/module-runner'

export type { ParsedStack, TestError } from '@vitest/utils'

export type ArgumentsType<T> = T extends (...args: infer U) => any ? U : never

export interface AfterSuiteRunMeta {
  coverage?: unknown
  testFiles: string[]
  environment: string
  projectName?: string
}

export interface UserConsoleLog {
  content: string
  origin?: string
  browser?: boolean
  type: 'stdout' | 'stderr'
  taskId?: string
  time: number
  size: number
  /** The zero-based retry index of the attempt that printed the log. */
  retryIndex?: number
  /** The zero-based repeat index of the attempt that printed the log. */
  repeatIndex?: number
}

interface ModuleGraphModules {
  [id: string]: { external: boolean; imports: string[] }
}

export interface ModuleGraphData {
  modules: ModuleGraphModules
  roots: string[]
}

export interface SharedModuleGraphByProject {
  [projectName: string]: { [environmentName: string]: SharedModuleGraphData }
}

export interface SharedModuleGraphData {
  modules: ModuleGraphModules
  rootsByTestFile: { [testFile: string]: string[] }
}

export interface ProvidedContext {}

export interface ResolveFunctionResult {
  id: string
  file: string
  url: string
}

export type ModuleType = 'cjs' | 'esm'

export type VitestFetchResult = FetchResult & {
  moduleType?: ModuleType
  // the source map of `code` as a JSON string, `code` has no source map comment
  sourceMap?: string
}

export interface FetchCachedFileSystemResult {
  cached: true
  tmp: string
  id: string
  file: string | null
  url: string
  invalidate: boolean
  moduleType?: ModuleType
}

// These need to be compatible with Tinyrainbow's bg-colors, and CSS's background-color
export type LabelColor =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'

export interface AsyncLeak {
  filename: string
  projectName: string
  stack: string
  type: string
}
