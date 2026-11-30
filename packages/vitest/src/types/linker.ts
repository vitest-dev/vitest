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
  // the module loader that asks, the server keeps the modules that it has
  session: string
  // the responses that the module loader added to its graph after its last request
  acks: number[]
  // the static mocks of the setup files and of this file replace modules
  testFile?: string
  // the root is loaded even if a mock replaces it
  original?: boolean
}

export type LinkRequest = Omit<FetchModuleGraphOptions, 'testFile'>

export interface LinkedModuleExports {
  // names of local and re-exported bindings in sorted order, `export *` names are not included
  names: string[]
  // specifiers of `export *` sources
  star: string[]
  // the import of each re-exported name and the name in it, `null` for the namespace of the import
  from?: Record<string, [specifier: string, name: string | null]>
  // `export default function () {}`, like in ES modules the name of the function is "default"
  anonymousDefault?: true
}

/**
 * The imports that the code of a module reads. `2:a` is the name `a` of the import
 * with the index 2, `2*` is its namespace.
 */
export interface LinkedModuleUses {
  // the reads that happen when the module runs
  always: string[]
  // the other reads in the code of each export, they happen only if other code uses the export
  exports?: Record<string, string[]>
}

export interface LinkedModule {
  id: string
  url: string
  file: string | null
  // the code, or the file that has the code with the source map
  code?: string
  sourceMap?: string
  tmp?: string
  moduleType?: ModuleType
  topLevelAwait: boolean
  // static imports in source order, `__module_runner_import__(index)` imports one,
  // with the names that the import must export
  imports: [specifier: string, dependency: LinkedDependency, requiredNames?: string[]][]
  // the module has only import and export-from declarations, it is not compiled
  reexportOnly?: boolean
  // like rolldown, a CommonJS import gets `module.exports` as the default export in an ES module package
  nodeMode?: boolean
  // the offset of the spaces after the export definitions, the module loader can put `yield;` there
  exportsEnd?: number
  // null if the export names cannot be known without evaluating the module
  exports: LinkedModuleExports | null
  // the module has side effects or reads global variables
  eager: boolean
  // the paths of the static `vi.mock` and `vi.unmock` calls, resolved like the imports of the module
  mocks?: Record<string, LinkedMockPath | null>
  // the modules of the `vi.requireActual` and `vi.requireMock` calls with a static path,
  // they are in the graph, but they run only when the call needs them
  requireActual?: Record<string, LinkedDependency>
  requireMock?: Record<string, LinkedDependency>
  // `vi.mock` or `vi.hoisted` run before the imports, so the module requests its imports itself
  hoisted?: boolean
  // only the imports of modules that the server sent, a module without them has no table
  uses?: LinkedModuleUses
}

export interface LinkedMockPath {
  id: string
  file: string
  url: string
}

export interface LinkedModuleGraph {
  root: LinkedDependency
  modules: LinkedModule[]
  // the module loader sends this number back after it adds the modules
  response: number
}
