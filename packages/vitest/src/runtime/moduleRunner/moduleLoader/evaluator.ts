import type {
  EvaluatedModuleNode,
  EvaluatedModules,
  ModuleEvaluator,
  ModuleRunnerImportMeta,
} from 'vite/module-runner'
import type { InteropPrimitives, VitestVmOptions } from '../evaluatorUtils'
import type { ModuleExecutionInfo } from '../moduleDebug'
import { createRequire, isBuiltin } from 'node:module'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  applyImportMetaDefines,
  createImportMetaEnvProxy,
  createInteropProxy,
  createModuleRequire,
  enhanceMissingCjsGlobalsError,
  getDefaultRequestStubs,
  toImportUrl,
} from '../evaluatorUtils'
import { ModuleDebug } from '../moduleDebug'
import { DYNAMIC_IMPORT, EXPORT_ALL, EXPORTS, IMPORT, IMPORT_META } from './names'
import { createModuleNamespace, isNativeModuleNamespace } from './namespace'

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
  // `import()` returns a promise of the vm context
  contextPromises?: boolean
}

/**
 * The functions that the code of a module calls, see `names.ts`.
 */
export interface LoaderContext {
  // the index of the declaration, see `LoaderModule.declarations`
  import: (index: number, wait?: boolean) => unknown
  // `import.defer()` is the method `defer`
  dynamicImport: ((specifier: unknown, options?: unknown) => Promise<unknown>) & {
    defer: (specifier: unknown, options?: unknown) => Promise<unknown>
  }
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
  // of the context that runs the modules
  readonly TypeError: TypeErrorConstructor
  private Promise: PromiseConstructor
  private stubs: Record<string, any>
  private debug = new ModuleDebug()
  private scopeNames: string[]
  private scopeValues: unknown[]
  private primitives: InteropPrimitives

  constructor(
    private options: LoaderEvaluatorOptions = {},
    private vmOptions?: VitestVmOptions,
  ) {
    this.env = options.metaEnv ?? createImportMetaEnvProxy()
    this.stubs = getDefaultRequestStubs(vmOptions?.context)
    this.scopeNames = Object.keys(options.scope ?? {})
    this.scopeValues = Object.values(options.scope ?? {})
    this.Promise = vmOptions ? vm.runInContext('Promise', vmOptions.context) : Promise
    this.TypeError = vmOptions ? vm.runInContext('TypeError', vmOptions.context) : TypeError
    this.primitives = vmOptions
      ? vm.runInContext('({ Proxy, Reflect })', vmOptions.context)
      : { Proxy, Reflect }
  }

  /**
   * Evaluates a module, synchronously if it has no top-level `await`.
   */
  runModule(
    context: LoaderContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
    topLevelAwait = false,
    onFinished: () => void = noop,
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
    // `Promise.resolve` waits longer for a promise of another context
    const finished = Promise.prototype.then.call(
      result,
      () => {
        execution.finish()
        scope.done()
        onFinished()
      },
      (error: unknown) => {
        execution.finish()
        throw enhanceError(error, scope)
      },
    )
    return Promise.resolve(finished).then(noop)
  }

  /**
   * Creates the scope of a module and runs only its export definitions,
   * the code must have `yield;` after them. The returned function runs the rest of the module.
   */
  instantiateModule(
    context: LoaderContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
    topLevelAwait = false,
    onFinished: () => void = noop,
  ): () => void | Promise<void> {
    const scope = this.createScope(context, module)
    const execution = this.compile(
      module,
      scope.names,
      code,
      topLevelAwait ? 'async function*' : 'function*',
    )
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
      if (topLevelAwait) {
        return Promise.resolve(generator.next())
          .then(
            () => {
              scope.done()
              onFinished()
            },
            (error: unknown) => {
              throw enhanceError(error, scope)
            },
          )
          .finally(finish)
      }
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

  // the promise that `import()` returns
  toImportPromise<T>(promise: Promise<T>): Promise<T> {
    return this.vmOptions && this.options.contextPromises
      ? new this.Promise((resolve, reject) => promise.then(resolve, reject))
      : promise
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
    interop?: { commonjs: boolean; nodeMode: boolean },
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
      return this.interop(file, namespace)
    }
    // the default export of a CommonJS namespace in Node is `module.exports`
    return interop?.commonjs ? toCommonJsNamespace(namespace.default, interop.nodeMode) : namespace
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
      return this.interop(toImportUrl(id), namespace)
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
    const globalObject: Record<string, any> = this.vmOptions?.context ?? globalThis
    applyImportMetaDefines(meta, globalObject)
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
      createModuleRequire(meta.url, this.vmOptions),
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
    kind: 'function' | 'async function' | 'function*' | 'async function*',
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

  // ES modules have no interop
  private interop(file: string, namespace: any): any {
    return file.endsWith('.mjs') || !('default' in namespace)
      ? namespace
      : createInteropProxy(namespace, this.primitives)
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
// the proxy of `createInteropProxy` reports names that the namespace does not have,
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

// an ES module that reads a CommonJS variable gets a hint
function enhanceError(error: unknown, scope: ModuleScope): unknown {
  return scope.commonjs ? error : enhanceMissingCjsGlobalsError(error)
}
