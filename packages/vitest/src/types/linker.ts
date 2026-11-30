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

/**
 * An import or export-from declaration: the index of its specifier in `imports`,
 * and the names that it imports, `null` for `export *`.
 */
export type LinkedDeclaration = [importIndex: number, names: string[] | null]

export interface LinkedModuleExports {
  // names of local and re-exported bindings, `export *` names are not included
  names: string[]
  // specifiers of `export *` sources
  star: string[]
  // the import of each re-exported name and the name in it, `null` for the namespace of the import
  from?: Record<string, [specifier: string, name: string | null]>
  // `export default function () {}`, like in ES modules the name of the function is "default"
  anonymousDefault?: true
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
  // static imports in source order
  imports: [specifier: string, dependency: LinkedDependency][]
  // the import and export-from declarations in source order
  declarations: LinkedDeclaration[]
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
  // `vi.mock` or `vi.hoisted` run before the imports, so the module requests its imports itself
  hoisted?: boolean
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
