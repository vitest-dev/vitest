import type {
  EvaluatedModuleNode,
  EvaluatedModules,
  ModuleEvaluator,
  ModuleRunnerImportMeta,
} from 'vite/module-runner'
import type { ModuleExecutionInfo } from '../moduleDebug'
import type { VitestVmOptions } from '../moduleRunner'
import { createRequire, isBuiltin } from 'node:module'
import { isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { ModuleDebug } from '../moduleDebug'
import { createImportMetaEnvProxy, getDefaultRequestStubs, isPrimitive } from '../moduleEvaluator'
import { DYNAMIC_IMPORT, EXPORT_ALL, EXPORTS, IMPORT, IMPORT_META } from './names'
import { createModuleNamespace, isNativeModuleNamespace } from './namespace'

const isWindows = process.platform === 'win32'
const nodeRequire = createRequire(import.meta.url)
const GET_BUILTIN_MODULE = process.getBuiltinModule.bind(process)
// Node.js 23 added the "module.exports" export to CommonJS namespaces
const hasModuleExportsName = Number(process.versions.node.split('.')[0]) >= 23

// in the order of the values of `createScope`
const MODULE_ARGUMENTS = [IMPORT, DYNAMIC_IMPORT, EXPORTS, EXPORT_ALL, IMPORT_META]
const COMMONJS_ARGUMENTS = ['__filename', '__dirname', 'module', 'exports', 'require']

// a fresh context of the vm pools runs the same compiled script again
const vmScripts = new Map<string, vm.Script>()

export interface LoaderEvaluatorOptions {
  metaEnv?: ModuleRunnerImportMeta['env']
  // `true` gives the imports of external modules the interop of Vitest
  interopDefault?: boolean | undefined
  moduleExecutionInfo?: ModuleExecutionInfo
  evaluatedModules?: EvaluatedModules
  getCurrentTestFilepath?: () => string | undefined
  getEnvironmentName?: () => string
  // the variables of a web worker in the scope of each module
  scope?: Record<string, unknown>
}

/**
 * The functions that the code of a module calls, see `names.ts`.
 */
export interface LoaderContext {
  // the index of the declaration, see `LinkedModule.declarations`
  import: (index: number, wait?: boolean) => unknown
  dynamicImport: (specifier: unknown) => Promise<unknown>
  // pairs of a name and its getter
  defineExports: (...definitions: (string | (() => unknown))[]) => void
  // the index of the `export *` declaration
  exportAll: (index: number, wait?: boolean) => unknown
  meta: ModuleRunnerImportMeta
  // the namespace of the module, a CommonJS module gets the names of `module.exports`
  exports: Record<string, unknown>
}

interface ModuleScope {
  names: string[]
  values: unknown[]
  // `this` of the module: `undefined` in an ES module, `module.exports` in a CommonJS module
  self: unknown
  done: () => void
  commonjs: boolean
}

/**
 * Runs the modules of the module loader and loads the modules that Node runs.
 */
export class LoaderEvaluator implements ModuleEvaluator {
  readonly env: ModuleRunnerImportMeta['env']
  private stubs: Record<string, any>
  private debug = new ModuleDebug()
  private scopeNames: string[]
  private scopeValues: unknown[]

  constructor(
    private options: LoaderEvaluatorOptions = {},
    private vmOptions?: VitestVmOptions,
  ) {
    this.env = options.metaEnv ?? createImportMetaEnvProxy()
    this.stubs = getDefaultRequestStubs(vmOptions?.context)
    this.scopeNames = Object.keys(options.scope ?? {})
    this.scopeValues = Object.values(options.scope ?? {})
  }

  /**
   * Evaluates a module, synchronously if it has no top-level `await`.
   */
  runLinkedModule(
    context: LoaderContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
    topLevelAwait = false,
  ): void | Promise<void> {
    const scope = this.createScope(context, module)
    const execution = this.compile(
      module,
      scope.names,
      code,
      topLevelAwait ? 'async function' : 'function',
    )
    let result: unknown
    try {
      result = execution.run.apply(scope.self, scope.values)
    } catch (error: unknown) {
      execution.finish()
      throw enhanceError(error, scope)
    }
    if (!topLevelAwait) {
      execution.finish()
      scope.done()
      return
    }
    return Promise.resolve(result).then(
      () => {
        execution.finish()
        scope.done()
      },
      (error: unknown) => {
        execution.finish()
        throw enhanceError(error, scope)
      },
    )
  }

  /**
   * Creates the scope of a module and runs only its export definitions,
   * the code must have `yield;` after them. The returned function runs the rest of the module.
   */
  instantiateLinkedModule(
    context: LoaderContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
  ): () => void {
    const scope = this.createScope(context, module)
    const execution = this.compile(module, scope.names, code, 'function*')
    let generator: Iterator<unknown>
    try {
      const created = execution.run.apply(scope.self, scope.values)
      if (!isIterator(created)) {
        throw new TypeError(`[vitest] "${module.id}" was not compiled as a generator.`)
      }
      generator = created
      generator.next()
    } catch (error: unknown) {
      throw enhanceError(error, scope)
    } finally {
      execution.finish()
    }
    return () => {
      const finish = execution.measure()
      try {
        generator.next()
        scope.done()
      } catch (error: unknown) {
        throw enhanceError(error, scope)
      } finally {
        finish()
      }
    }
  }

  // the module loader runs every module itself, the code is not in the form of Vite
  async runInlinedModule(
    _context: unknown,
    _code: string,
    module: Readonly<EvaluatedModuleNode>,
  ): Promise<void> {
    throw new Error(`[vitest] "${module.id}" must be imported through the module loader.`)
  }

  async runExternalModule(
    id: string,
    linked?: { commonjs: boolean; nodeMode: boolean },
  ): Promise<any> {
    if (id in this.stubs) {
      return this.stubs[id]
    }
    const file = toImportUrl(id)
    const importer = this.options.evaluatedModules
      ?.getModuleById(id)
      ?.importers.values()
      .next().value
    const filename = id.startsWith('file://') ? fileURLToPath(id) : id
    const finish = this.debug.startCalculateModuleExecutionInfo(filename, {
      startOffset: 0,
      external: true,
      importer,
    })
    let namespace: any
    try {
      namespace = await (this.vmOptions
        ? this.vmOptions.externalModulesExecutor.import(file)
        : import(file))
    } finally {
      this.options.moduleExecutionInfo?.set(filename, finish())
    }
    if (this.options.interopDefault !== false) {
      return interopExternalModule(file, namespace, this.vmOptions?.context)
    }
    // the default export of a CommonJS namespace in Node is `module.exports`
    return linked?.commonjs ? toCommonJsNamespace(namespace.default, linked.nodeMode) : namespace
  }

  /**
   * Loads an external module synchronously.
   */
  requireExternalModule(id: string, nodeMode = false): any {
    if (id in this.stubs) {
      return this.stubs[id]
    }
    let required: unknown
    if (this.vmOptions) {
      required = this.vmOptions.externalModulesExecutor.require(
        isBuiltin(id) ? id : toRequirePath(id),
      )
    } else if (isBuiltin(id)) {
      required = GET_BUILTIN_MODULE(id)
    } else {
      required = nodeRequire(toRequirePath(id))
    }
    if (this.options.interopDefault !== false) {
      const namespace = isNativeModuleNamespace(required)
        ? required
        : createCommonJsNamespace(required, isBuiltin(id))
      return interopExternalModule(toImportUrl(id), namespace, this.vmOptions?.context)
    }
    if (isNativeModuleNamespace(required)) {
      return required
    }
    return toCommonJsNamespace(required, nodeMode || isBuiltin(id))
  }

  /**
   * `requireExternalModule` can load the module.
   */
  canRequireExternalModule(id: string): boolean {
    if (!this.vmOptions || id in this.stubs || isBuiltin(id)) {
      return true
    }
    try {
      return this.vmOptions.externalModulesExecutor.canRequire(toRequirePath(id))
    } catch {
      // `import()` reports the error
      return false
    }
  }

  private createScope(context: LoaderContext, module: Readonly<EvaluatedModuleNode>): ModuleScope {
    const meta = context.meta
    meta.env = this.env
    const globalObject: Record<string, any> = this.vmOptions?.context ?? globalThis
    // `import.meta` defines evaluated by the runtime defines script;
    // `import.meta.env.*` entries are applied through `process.env` instead
    const metaDefines = globalObject.__vitest_worker__?.metaDefines
    if (metaDefines) {
      for (const key in metaDefines) {
        const segments = key.split('.')
        let target: any = meta
        for (let i = 0; i < segments.length - 1; i++) {
          target = target[segments[i]] || (target[segments[i]] = {})
        }
        target[segments[segments.length - 1]] = metaDefines[key]
      }
    }
    if (this.options.getCurrentTestFilepath?.() === module.file) {
      Object.defineProperty(meta, 'vitest', { get: () => globalObject.__vitest_index__ })
    }
    const names = [...MODULE_ARGUMENTS, ...this.scopeNames]
    const values = [
      context.import,
      context.dynamicImport,
      context.defineExports,
      context.exportAll,
      meta,
      ...this.scopeValues,
    ]
    const fetched = module.meta
    if (!fetched || !('moduleType' in fetched) || fetched.moduleType !== 'cjs') {
      return { names, values, self: undefined, done: noop, commonjs: false }
    }
    // a CommonJS module has its variables, and its namespace has the names of `module.exports`
    const commonjsModule: { exports: unknown } = { exports: {} }
    names.push(...COMMONJS_ARGUMENTS)
    values.push(
      meta.filename,
      meta.dirname,
      commonjsModule,
      commonjsModule.exports,
      this.createRequire(meta.url),
    )
    return {
      names,
      values,
      self: commonjsModule.exports,
      done: () => defineCommonJsExports(context.exports, commonjsModule.exports, true),
      commonjs: true,
    }
  }

  private compile(
    module: Readonly<EvaluatedModuleNode>,
    names: string[],
    code: string,
    kind: 'function' | 'async function' | 'function*',
  ): {
    run: (...args: unknown[]) => unknown
    finish: () => void
    measure: () => () => void
  } {
    const codeDefinition = `'use strict';(${kind}(${names.join(',')}){{`
    // the mock of `vi.mock(path, { spy: true })` reports the original file
    const filename = module.id.startsWith('mock:') ? module.id.slice(5) : module.id
    const options = { filename, lineOffset: 0, columnOffset: -codeDefinition.length }
    const importer = module.importers.values().next().value
    // coverage reads `startOffset` also when the worker stops while the module runs
    this.options.moduleExecutionInfo?.set(filename, {
      duration: 0,
      selfTime: 0,
      startOffset: codeDefinition.length,
      importer,
    })
    const measure = () => {
      const finish = this.debug.startCalculateModuleExecutionInfo(filename, {
        startOffset: codeDefinition.length,
        importer,
      })
      // the key is the file name of Node, coverage-v8 reads it
      return () => this.options.moduleExecutionInfo?.set(filename, finish())
    }
    const finish = measure()
    const wrappedCode = `${codeDefinition}${code}\n}})`
    try {
      const run = this.vmOptions
        ? this.getVmScript(`${module.id}\0${codeDefinition}`, wrappedCode, options).runInContext(
            this.vmOptions.context,
          )
        : vm.runInThisContext(wrappedCode, options)
      return { run, finish, measure }
    } catch (error) {
      finish()
      throw error
    }
  }

  private getVmScript(key: string, wrappedCode: string, options: vm.ScriptOptions): vm.Script {
    // one worker can run files of different environments, they transform the same id differently
    const environmentKey = `${this.options.getEnvironmentName?.() ?? ''}\0${key}`
    let script = vmScripts.get(environmentKey)
    if (!script) {
      script = new vm.Script(wrappedCode, options)
      vmScripts.set(environmentKey, script)
    }
    return script
  }

  private createRequire(url: string): NodeJS.Require | ((id: string) => never) {
    if (url.startsWith('data:')) {
      const require = (id: string): never => {
        throw new SyntaxError(
          `require() is not supported in virtual modules. Trying to call require("${id}") in ${url}`,
        )
      }
      require.resolve = require
      return require
    }
    return this.vmOptions
      ? this.vmOptions.externalModulesExecutor.createRequire(url)
      : createRequire(url)
  }
}

function noop(): void {}

function isIterator(value: unknown): value is Iterator<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'next' in value &&
    typeof value.next === 'function'
  )
}

function toRequirePath(id: string): string {
  if (id.startsWith('file://')) {
    return fileURLToPath(id)
  }
  if (isAbsolute(id)) {
    return id.split('?')[0]
  }
  // bare specifiers resolve like the `import()` of external modules
  return fileURLToPath(import.meta.resolve(id))
}

function toImportUrl(id: string): string {
  if (!isWindows || isBuiltin(id) || /^(?:node:|data:|http:|https:|file:)/.test(id)) {
    return id
  }
  const [filepath, query] = id.split('?')
  return query
    ? `${pathToFileURL(filepath).toString()}?${query}`
    : pathToFileURL(filepath).toString()
}

// like `__toESM` of rolldown: the default export is `module.exports`, unless the importer is
// not in node mode and the module has `__esModule`, then it is `module.exports.default`
export function toCommonJsNamespace(value: unknown, nodeMode: boolean): Record<string, unknown> {
  return Object.preventExtensions(defineCommonJsExports(createModuleNamespace(), value, nodeMode))
}

function defineCommonJsExports(
  namespace: Record<string, unknown>,
  value: unknown,
  nodeMode: boolean,
): Record<string, unknown> {
  const source =
    (typeof value === 'object' && value !== null) || typeof value === 'function' ? value : undefined
  const esModule = !nodeMode && !!source && !!Reflect.get(source, '__esModule')
  const names = new Set(source ? Object.getOwnPropertyNames(source) : [])
  if (!esModule) {
    names.add('default')
  }
  for (const name of Array.from(names).sort()) {
    if (name === 'default' && !esModule) {
      Object.defineProperty(namespace, name, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    } else if (source) {
      Object.defineProperty(namespace, name, {
        enumerable: Reflect.getOwnPropertyDescriptor(source, name)?.enumerable ?? true,
        configurable: true,
        get: () => Reflect.get(source, name),
      })
    }
  }
  return namespace
}

// https://nodejs.org/api/esm.html#commonjs-namespaces
// the proxy of `interopExternalModule` reports names that the namespace does not have,
// so the namespace stays extensible
function createCommonJsNamespace(value: unknown, builtin: boolean): Record<string, unknown> {
  const namespace = createModuleNamespace()
  const source =
    (typeof value === 'object' && value !== null) || typeof value === 'function' ? value : undefined
  const keys = new Set(['default', ...Object.keys(source ?? {})])
  if (hasModuleExportsName && !builtin) {
    keys.add('module.exports')
  }
  for (const key of Array.from(keys).sort()) {
    Object.defineProperty(
      namespace,
      key,
      key === 'default' || key === 'module.exports'
        ? { value, writable: true, enumerable: true, configurable: true }
        : { enumerable: true, configurable: true, get: () => source && Reflect.get(source, key) },
    )
  }
  return namespace
}

// the interop of Vitest with `deps.interopDefault: true`: the default export of a CommonJS
// module with `__esModule` is `module.exports.default`, and a named import can read it too
function interopExternalModule(file: string, namespace: any, context: vm.Context | undefined): any {
  if (file.endsWith('.mjs') || !('default' in namespace)) {
    return namespace
  }
  let mod = namespace
  let defaultExport = 'default' in mod ? mod.default : mod
  if (!isPrimitive(defaultExport) && defaultExport.__esModule) {
    mod = defaultExport
    if ('default' in defaultExport) {
      defaultExport = defaultExport.default
    }
  }
  const { Proxy, Reflect } = context
    ? vm.runInContext('({ Proxy, Reflect })', context)
    : { Proxy: globalThis.Proxy, Reflect: globalThis.Reflect }
  return new Proxy(mod, {
    get(mod: any, prop: string | symbol) {
      if (prop === 'default') {
        return defaultExport
      }
      return mod[prop] ?? defaultExport?.[prop]
    },
    has(mod: any, prop: string | symbol) {
      if (prop === 'default') {
        return defaultExport !== undefined
      }
      return prop in mod || (defaultExport && prop in defaultExport)
    },
    getOwnPropertyDescriptor(mod: any, prop: string | symbol) {
      const descriptor = Reflect.getOwnPropertyDescriptor(mod, prop)
      if (descriptor) {
        return descriptor
      }
      if (prop === 'default' && defaultExport !== undefined) {
        return { value: defaultExport, enumerable: true, configurable: true }
      }
    },
  })
}

const COMMONJS_REFERENCE_ERROR_RE = /^(__dirname|__filename|require|module|exports) is not defined$/
const ESM_HINTS: Record<string, string> = {
  __dirname: 'use "import.meta.dirname" instead of "__dirname"',
  __filename: 'use "import.meta.filename" instead of "__filename"',
  require: 'use "import" declarations or "createRequire(import.meta.url)" instead of "require"',
  module: 'use "export" declarations instead of "module.exports"',
  exports: 'use "export" declarations instead of "exports"',
}

// an ES module that reads a CommonJS variable gets a hint
function enhanceError(error: unknown, scope: ModuleScope): unknown {
  if (scope.commonjs || typeof error !== 'object' || error === null) {
    return error
  }
  if (!('name' in error) || error.name !== 'ReferenceError' || !('message' in error)) {
    return error
  }
  const message = error.message
  const name =
    typeof message === 'string' ? COMMONJS_REFERENCE_ERROR_RE.exec(message)?.[1] : undefined
  if (!name || typeof message !== 'string') {
    return error
  }
  const enhanced =
    `${message}\n\n` +
    `"${name}" is a CommonJS variable that is not available in ES modules. ` +
    `If this module is meant to be an ES module, ${ESM_HINTS[name]}. ` +
    `If it is meant to be a CommonJS module, use the ".cjs" file extension, set "type": "commonjs" in the nearest package.json, or externalize it with "server.deps.external".`
  if ('stack' in error && typeof error.stack === 'string') {
    error.stack = error.stack.replace(message, enhanced)
  }
  error.message = enhanced
  return error
}
