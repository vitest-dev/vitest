import type { ModuleType } from './general'

export interface LinkedExternal {
  externalize: string
  type: 'builtin' | 'module' | 'commonjs' | 'network'
  // the ES module graph of the external has top-level `await`
  topLevelAwait?: boolean
  // the files that declare the imported names, if the package has no side effects
  providers?: Record<string, LinkedProvider>
}

export interface LinkedProvider {
  externalize: string
  // `*` is the namespace of the file
  name: string
  topLevelAwait?: boolean
}

export interface LinkedModuleError {
  error: unknown
}

// a module that a static `vi.mock` factory replaces, its code was not sent
export interface LinkedMockedModule {
  mocked: string
  url: string
}

/**
 * The id of an inlined module, or how to load a module that is not inlined.
 */
export type LinkedDependency = string | LinkedExternal | LinkedModuleError | LinkedMockedModule

export interface FetchModuleGraphOptions {
  // the linker that asks, the server keeps the modules that it has
  session: string
  // the responses that the linker added to its graph after its last request
  acks: number[]
  // the static mocks of the setup files and of this file replace modules
  testFile?: string
  // the root is loaded even if a mock replaces it
  original?: boolean
}

export type LinkRequest = Omit<FetchModuleGraphOptions, 'testFile'>

export interface LinkedModuleExports {
  // names of local and re-exported bindings, `export *` names are not included
  names: string[]
  // specifiers of `export *` sources
  star: string[]
}

export interface LinkedModule {
  id: string
  url: string
  file: string | null
  // the code without `await` before static imports, or the file that has
  // the code with the source map and the offsets of those `await` keywords
  // (the classic module runners of global setup and web workers read the same file)
  code?: string
  sourceMap?: string
  tmp?: string
  importAwaits?: number[]
  moduleType?: ModuleType
  topLevelAwait: boolean
  // static imports in source order
  imports: [specifier: string, dependency: LinkedDependency][]
  // null if the export names cannot be known without evaluating the module
  exports: LinkedModuleExports | null
  // the module has side effects or reads global variables
  eager: boolean
}

export interface LinkedModuleGraph {
  root: LinkedDependency
  modules: LinkedModule[]
  // the linker sends this number back after it adds the modules
  response: number
}
