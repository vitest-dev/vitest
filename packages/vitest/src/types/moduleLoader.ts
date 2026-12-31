export interface LoaderExternal {
  externalize: string
  type: 'builtin' | 'module' | 'commonjs' | 'network'
  // the files that declare the imported names, if the package has no side effects
  providers?: Record<string, LoaderProvider>
}

export interface LoaderProvider {
  externalize: string
  // `*` is the namespace of the file
  name: string
}

export interface LoaderError {
  error: unknown
}

// a module that a static `vi.mock` factory replaces, its code was not sent
export interface LoaderReplaced {
  mocked: string
  url: string
}

/**
 * A module that the server did not transform: it has no side effects, and no code
 * that was sent reads it. The module loader asks for it if it needs it.
 */
export interface LoaderDeferred {
  deferred: string
  url: string
}

/**
 * The number of an inlined module in the session, or how to load a module that is not inlined.
 */
export type LoaderTarget = number | LoaderExternal | LoaderError | LoaderReplaced | LoaderDeferred

export interface DeferredRequest {
  id: string
  url: string
  importer: string
  // the names that the code reads, `null` for the namespace
  names: string[] | null
}

export interface FetchModuleGraphOptions {
  // the module loader that asks, the server keeps the modules that it has
  session: string
  // the responses that the module loader added to its graph after its last request
  acks: number[]
  // the static mocks of the setup files and of this file replace modules
  testFile?: string
  // the root is loaded even if a mock replaces it
  original?: boolean
  // the deferred modules that the module loader needs, the url and the importer are not used
  deferred?: DeferredRequest[]
}

export type ModuleGraphRequest = Omit<FetchModuleGraphOptions, 'testFile'>

export interface LoaderExports {
  // names of local and re-exported bindings in sorted order, `export *` names are not included
  names: string[]
  // the index of the import of each `export *`
  star: number[]
  // the index of the import of each re-exported name and the name in it,
  // `null` for the namespace of the import
  from?: Record<string, [importIndex: number, name: string | null]>
  // `export default function () {}`, like in ES modules the name of the function is "default"
  anonymousDefault?: true
}

/**
 * The imports that the code of a module reads. `2:a` is the name `a` of the import
 * with the index 2, `2*` is its namespace.
 */
export interface LoaderUses {
  // the reads that happen when the module runs
  always: string[]
  // the other reads in the code of each export, they happen only if other code uses the export
  exports?: Record<string, string[]>
}

// `names` are the names that the import must export
export type LoaderImport = [specifier: string, target: LoaderTarget, names?: string[]]

/**
 * A module of the response. A key that has no value or the value `false` is not sent.
 */
export interface LoaderModule {
  // the number of the module in the session
  n: number
  id: string
  url: string
  // not sent if it is equal to `id`
  file?: string | null
  // the code, or its place in `LoaderGraph.codeFile`: the start, the length of the code
  // and the length of the source map after it, in bytes
  code?: string
  sourceMap?: string
  position?: [start: number, code: number, sourceMap: number]
  // static imports in source order, `__module_runner_import__(index)` imports one
  imports: LoaderImport[]
  // the indexes of the `import * as` imports
  namespaces?: number[]
  // the indexes of the `import defer` imports
  defer?: number[]
  // null if the export names cannot be known without evaluating the module
  exports: LoaderExports | null
  // the module has side effects or reads global variables
  sideEffects?: true
  topLevelAwait?: true
  commonjs?: true
  // like rolldown, a CommonJS import gets `module.exports` as the default export in an ES module package
  nodeMode?: true
  // the module has only import and export-from declarations, it is not compiled
  reexportOnly?: true
  // `vi.mock` or `vi.hoisted` run before the imports, so the module requests its imports itself
  hoistedMocks?: true
  // the offset of the spaces after the export definitions, the module loader can put `yield;` there
  exportsEnd?: number
  // the paths of the static `vi.mock` and `vi.unmock` calls, resolved like the imports of the module
  mocks?: Record<string, LoaderMockPath | null>
  // the modules of the `vi.requireActual` and `vi.requireMock` calls with a static path,
  // they are in the graph, but they run only when the call needs them
  requireActual?: Record<string, LoaderTarget>
  requireMock?: Record<string, LoaderTarget>
  // only the imports of modules that the server sent and of packages with `providers`,
  // a module without them has no table
  uses?: LoaderUses
}

export interface LoaderMockPath {
  id: string
  file: string
  url: string
}

export interface LoaderGraph {
  root: LoaderTarget
  modules: LoaderModule[]
  // the modules that are the same for every worker, as a JSON array
  packed?: string
  // the module loader sends this number back after it adds the modules
  response: number
  // the file with the code of the modules that have a `position`
  codeFile?: string
  // what the requested deferred modules load, by their id
  deferred?: Record<string, LoaderTarget>
}
