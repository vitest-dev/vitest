import type { Span } from '@opentelemetry/api'
import type {
  EvaluatedModuleNode,
  ModuleEvaluator,
  ModuleRunnerContext,
  ModuleRunnerImportMeta,
} from 'vite/module-runner'
import type { VitestFetchResult } from '../../types/general'
import type { GetterTracker } from '../getter-tracker'
import type { VitestEvaluatedModules } from './evaluatedModules'
import type { ModuleExecutionInfo } from './moduleDebug'
import type { VitestVmOptions } from './moduleRunner'
import { createRequire, isBuiltin } from 'node:module'
import { isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import {
  ssrDynamicImportKey,
  ssrExportAllKey,
  ssrImportKey,
  ssrImportMetaKey,
  ssrModuleExportsKey,
} from 'vite/module-runner'
import { Traces } from '../../utils/traces'
import { ModuleDebug } from './moduleDebug'
import { createModuleNamespace, isNativeModuleNamespace } from './moduleLoader/namespace'

const isWindows = process.platform === 'win32'
const nodeRequire = createRequire(import.meta.url)
// Node.js 23 added the "module.exports" export to CommonJS namespaces
const hasModuleExportsName = Number(process.versions.node.split('.')[0]) >= 23
const GET_BUILTIN_MODULE = process.getBuiltinModule.bind(process)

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

// like `__toESM` of rolldown: the default export is `module.exports`, unless the importer is
// not in node mode and the module has `__esModule`, then it is `module.exports.default`
function toCommonJsNamespace(value: unknown, nodeMode: boolean): Record<string, unknown> {
  const namespace = createModuleNamespace()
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
  return Object.preventExtensions(namespace)
}

// Compiled scripts of inlined modules, shared across vm contexts: vm pools
// evaluate every module again in each fresh context, but the compiled script
// holds no per-context state (Vite rewrites dynamic imports to
// `__vite_ssr_dynamic_import__`, so no per-context import callback is baked
// in) — only its evaluation has to happen per context. Keyed by module id
// (`mock:` ids stay distinct from their originals) and Vite environment: one
// worker can run files of different environments, which transform the same id
// differently.
const vmInlineScriptCache = new Map<string, vm.Script>()

/**
 * @internal
 */
export interface LinkedModuleContext extends ModuleRunnerContext {
  // reads a binding of an import before the line of the import runs
  __vitest_reexport__: (specifier: string, name: string | null) => unknown
}

function isIterator(value: unknown): value is Iterator<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'next' in value &&
    typeof value.next === 'function'
  )
}

function getVmInlineScript(
  environment: string,
  id: string,
  wrappedCode: string,
  options: vm.ScriptOptions,
): vm.Script {
  const key = `${environment}:${id}`
  let script = vmInlineScriptCache.get(key)
  if (!script) {
    script = new vm.Script(wrappedCode, options)
    vmInlineScriptCache.set(key, script)
  }
  return script
}

export interface VitestModuleEvaluatorOptions {
  evaluatedModules?: VitestEvaluatedModules
  metaEnv?: ModuleRunnerImportMeta['env']
  interopDefault?: boolean | undefined
  injectCjsGlobals?: boolean | undefined
  moduleExecutionInfo?: ModuleExecutionInfo
  getCurrentTestFilepath?: () => string | undefined
  getEnvironmentName?: () => string
  compiledFunctionArgumentsNames?: string[]
  compiledFunctionArgumentsValues?: unknown[]
  getterTracker?: GetterTracker
  /**
   * @internal
   */
  traces?: Traces
}

export class VitestModuleEvaluator implements ModuleEvaluator {
  public stubs: Record<string, any> = {}
  public env: ModuleRunnerImportMeta['env']
  private vm: VitestVmOptions | undefined

  private compiledFunctionArgumentsNames?: string[]
  private compiledFunctionArgumentsValues: unknown[] = []
  private getterTracker: GetterTracker | undefined

  static EXPORTS_MAX_INVOCATIONS = 1_000_000

  private primitives: {
    Object: typeof Object
    Proxy: typeof Proxy
    Reflect: typeof Reflect
  }

  private globalObject: unknown

  private debug = new ModuleDebug()
  private _otel: Traces
  private _evaluatedModules?: VitestEvaluatedModules

  constructor(
    private options: VitestModuleEvaluatorOptions = {},
    vmOptions?: VitestVmOptions | undefined,
  ) {
    this._otel = options.traces || new Traces({ enabled: false })
    this.env = options.metaEnv ?? createImportMetaEnvProxy()
    this.vm = vmOptions
    this.stubs = getDefaultRequestStubs(vmOptions?.context)
    this._evaluatedModules = options.evaluatedModules
    if (options.compiledFunctionArgumentsNames) {
      this.compiledFunctionArgumentsNames = options.compiledFunctionArgumentsNames
    }
    if (options.compiledFunctionArgumentsValues) {
      this.compiledFunctionArgumentsValues = options.compiledFunctionArgumentsValues
    }
    if (vmOptions) {
      this.primitives = vm.runInContext('({ Object, Proxy, Reflect })', vmOptions.context)
      this.globalObject = vm.runInContext('globalThis', vmOptions.context)
    } else {
      this.primitives = {
        Object,
        Proxy,
        Reflect,
      }
      this.globalObject = globalThis
    }
    this.getterTracker = options.getterTracker
  }

  private convertIdToImportUrl(id: string) {
    // TODO: vitest returns paths for external modules, but Vite returns file://
    // REMOVE WHEN VITE 6 SUPPORT IS OVER
    // unfortunately, there is a bug in Vite where ID is resolved incorrectly, so we can't return files until the fix is merged
    // https://github.com/vitejs/vite/pull/20449
    if (!isWindows || isBuiltin(id) || /^(?:node:|data:|http:|https:|file:)/.test(id)) {
      return id
    }
    const [filepath, query] = id.split('?')
    if (query) {
      return `${pathToFileURL(filepath).toString()}?${query}`
    }
    return pathToFileURL(filepath).toString()
  }

  async runExternalModule(
    id: string,
    linked?: { commonjs: boolean; nodeMode: boolean },
  ): Promise<any> {
    if (id in this.stubs) {
      return this.stubs[id]
    }

    const file = this.convertIdToImportUrl(id)

    // this will always be 1 element because it's cached after load
    const importers = this._evaluatedModules?.getModuleById(id)?.importers
    const importer = importers?.values().next().value
    const filename = id.startsWith('file://') ? fileURLToPath(id) : id
    const finishModuleExecutionInfo = this.debug.startCalculateModuleExecutionInfo(filename, {
      startOffset: 0,
      external: true,
      importer,
    })
    const namespace = await this._otel
      .$(
        'vitest.module.external',
        {
          attributes: { 'code.file.path': file },
        },
        () => (this.vm ? this.vm.externalModulesExecutor.import(file) : import(file)),
      )
      .finally(() => {
        this.options.moduleExecutionInfo?.set(filename, finishModuleExecutionInfo())
      })

    if (linked && this.options.interopDefault === false) {
      // the default export of a CommonJS namespace in Node is `module.exports`
      return linked.commonjs ? toCommonJsNamespace(namespace.default, linked.nodeMode) : namespace
    }
    return this.interopExternalModule(file, namespace)
  }

  /**
   * Loads an external module synchronously.
   * @internal
   */
  requireExternalModule(id: string, nodeMode = false): any {
    if (id in this.stubs) {
      return this.stubs[id]
    }
    const file = this.convertIdToImportUrl(id)
    let required: unknown
    if (this.vm) {
      required = this.vm.externalModulesExecutor.require(isBuiltin(id) ? id : toRequirePath(id))
    } else if (isBuiltin(id)) {
      required = GET_BUILTIN_MODULE(id)
    } else {
      required = nodeRequire(toRequirePath(id))
    }
    if (isNativeModuleNamespace(required)) {
      return this.options.interopDefault === false
        ? required
        : this.interopExternalModule(file, required)
    }
    if (this.options.interopDefault === false) {
      return toCommonJsNamespace(required, nodeMode || isBuiltin(id))
    }
    return this.interopExternalModule(file, createCommonJsNamespace(required, isBuiltin(id)))
  }

  /**
   * `requireExternalModule` can load the module.
   * @internal
   */
  canRequireExternalModule(id: string): boolean {
    if (!this.vm || id in this.stubs || isBuiltin(id)) {
      return true
    }
    try {
      return this.vm.externalModulesExecutor.canRequire(toRequirePath(id))
    } catch {
      // `import()` reports the error
      return false
    }
  }

  private interopExternalModule(file: string, namespace: any): any {
    if (!this.shouldInterop(file, namespace)) {
      return namespace
    }

    const { mod, defaultExport } = interopModule(namespace)
    const { Proxy, Reflect } = this.primitives

    const proxy = new Proxy(mod, {
      get(mod, prop) {
        if (prop === 'default') {
          return defaultExport
        }
        return mod[prop] ?? defaultExport?.[prop]
      },
      has(mod, prop) {
        if (prop === 'default') {
          return defaultExport !== undefined
        }
        return prop in mod || (defaultExport && prop in defaultExport)
      },
      getOwnPropertyDescriptor(mod, prop) {
        const descriptor = Reflect.getOwnPropertyDescriptor(mod, prop)
        if (descriptor) {
          return descriptor
        }
        if (prop === 'default' && defaultExport !== undefined) {
          return {
            value: defaultExport,
            enumerable: true,
            configurable: true,
          }
        }
      },
    })
    return proxy
  }

  async runInlinedModule(
    context: ModuleRunnerContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
  ): Promise<any> {
    return this._otel.$('vitest.module.inline', (span) =>
      this._runInlinedModule(context, code, module, span),
    )
  }

  private _createCJSGlobals(
    context: ModuleRunnerContext,
    module: Readonly<EvaluatedModuleNode>,
    span: Span,
  ) {
    const { Reflect, Proxy, Object } = this.primitives

    const exportsObject = context[ssrModuleExportsKey]
    const SYMBOL_NOT_DEFINED = Symbol('not defined')
    let moduleExports: unknown = SYMBOL_NOT_DEFINED
    // this proxy is triggered only on exports.{name} and module.exports access
    // inside the module itself. imported module is always "exports"
    const cjsExports = new Proxy(exportsObject, {
      get: (target, p, receiver) => {
        if (Reflect.has(target, p)) {
          return Reflect.get(target, p, receiver)
        }
        return Reflect.get(Object.prototype, p, receiver)
      },
      getPrototypeOf: () => Object.prototype,
      set: (_, p, value) => {
        span.addEvent(`cjs export proxy is triggered for ${String(p)}`)
        // treat "module.exports =" the same as "exports.default =" to not have nested "default.default",
        // so "exports.default" becomes the actual module
        if (
          p === 'default' &&
          this.shouldInterop(module.file, { default: value }) &&
          cjsExports !== value
        ) {
          span.addEvent('`exports.default` is assigned, copying values')
          exportAll(cjsExports, value)
          exportsObject.default = value
          return true
        }

        if (!Reflect.has(exportsObject, 'default')) {
          exportsObject.default = {}
        }

        // returns undefined, when accessing named exports, if default is not an object
        // but is still present inside hasOwnKeys, this is Node behaviour for CJS
        if (moduleExports !== SYMBOL_NOT_DEFINED && isPrimitive(moduleExports)) {
          span.addEvent(
            `\`exports.${String(p)}\` is assigned, but module.exports is a primitive. assigning "undefined" values instead to comply with ESM`,
          )
          defineExport(exportsObject, p, () => undefined)
          return true
        }

        if (!isPrimitive(exportsObject.default)) {
          exportsObject.default[p] = value
        }

        if (p !== 'default') {
          defineExport(exportsObject, p, () => value)
        }

        return true
      },
    })

    const moduleProxy = {
      set exports(value) {
        span.addEvent('`module.exports` is assigned directly, copying all properties to `exports`')
        exportAll(cjsExports, value)
        exportsObject.default = value
        moduleExports = value
      },
      get exports() {
        return cjsExports
      },
    }

    const require = this.createRequire(context[ssrImportMetaKey].url)

    return {
      exports: cjsExports,
      module: moduleProxy,
      require,
      __filename: context[ssrImportMetaKey].filename,
      __dirname: context[ssrImportMetaKey].dirname,
    }
  }

  private _prepareInlinedModule(
    context: ModuleRunnerContext,
    module: Readonly<EvaluatedModuleNode>,
    span: Span,
    linked = false,
  ): {
    argumentsList: string[]
    argumentsValues: unknown[]
    injectCjsGlobals: boolean
    cjsExports?: unknown
  } {
    const meta = context[ssrImportMetaKey]
    meta.env = this.env

    const globalNamespace = this.vm?.context || globalThis
    // `import.meta` defines evaluated by the runtime defines script;
    // `import.meta.env.*` entries are applied through `process.env` instead
    const metaDefines = (globalNamespace as any).__vitest_worker__?.metaDefines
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

    const testFilepath = this.options.getCurrentTestFilepath?.()
    if (testFilepath === module.file) {
      Object.defineProperty(meta, 'vitest', {
        // @ts-expect-error injected untyped global
        get: () => globalNamespace.__vitest_index__,
      })
    }

    span.setAttribute('code.file.path', meta.filename)

    const __vite_ssr_exportName__ =
      context.__vite_ssr_exportName__ ||
      ((name: string, getter: () => unknown) =>
        Object.defineProperty(context[ssrModuleExportsKey], name, {
          enumerable: true,
          configurable: true,
          get: getter,
        }))

    let __vite_track_exportName__: ((name: string, getter: () => unknown) => void) | undefined
    const getterTracker = this.getterTracker
    if (getterTracker) {
      __vite_track_exportName__ = getterTracker.createTracker(module.id, __vite_ssr_exportName__)
    }

    const argumentsList = [
      ssrModuleExportsKey,
      ssrImportMetaKey,
      ssrImportKey,
      ssrDynamicImportKey,
      ssrExportAllKey,
      // vite 7 support
      '__vite_ssr_exportName__',
    ]

    const argumentsValues: unknown[] = [
      context[ssrModuleExportsKey],
      context[ssrImportMetaKey],
      context[ssrImportKey],
      context[ssrDynamicImportKey],
      context[ssrExportAllKey],
      __vite_track_exportName__ || __vite_ssr_exportName__,
    ]

    if (linked && '__vitest_reexport__' in context) {
      argumentsList.push('__vitest_reexport__')
      argumentsValues.push(context.__vitest_reexport__)
    }

    // the module type is provided by the server only when `injectCjsGlobals` is disabled
    // or the module loader runs the module. CommonJS modules always receive these variables
    // because they are part of the module scope, without them the module cannot be evaluated at all
    const isCommonJs = (module.meta as VitestFetchResult | undefined)?.moduleType === 'cjs'
    // TODO@discuss switch the default in Vitest 6(?)
    // backwards compat for vite-node
    const injectCjsGlobals = isCommonJs || (!linked && this.options.injectCjsGlobals !== false)
    let cjsExports: unknown

    if (injectCjsGlobals) {
      const cjsGlobals = this._createCJSGlobals(context, module, span)
      cjsExports = isCommonJs ? cjsGlobals.exports : undefined
      argumentsList.push('__filename', '__dirname', 'module', 'exports', 'require')

      argumentsValues.push(
        cjsGlobals.__filename,
        cjsGlobals.__dirname,
        cjsGlobals.module,
        cjsGlobals.exports,
        cjsGlobals.require,
      )
    }

    if (this.compiledFunctionArgumentsNames) {
      argumentsList.push(...this.compiledFunctionArgumentsNames)
    }

    if (this.compiledFunctionArgumentsValues) {
      argumentsValues.push(...this.compiledFunctionArgumentsValues)
    }

    span.setAttribute('vitest.module.arguments', argumentsList)

    return { argumentsList, argumentsValues, injectCjsGlobals, cjsExports }
  }

  private async _runInlinedModule(
    context: ModuleRunnerContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
    span: Span,
  ): Promise<any> {
    const { argumentsList, argumentsValues, injectCjsGlobals } = this._prepareInlinedModule(
      context,
      module,
      span,
    )
    // add 'use strict' since ESM enables it by default.
    // V8 compiles a function in parentheses eagerly, so the module code is parsed once
    const codeDefinition = `'use strict';(async function(${argumentsList.join(',')}){{`
    const execution = this._compileInlinedModule(
      module,
      codeDefinition,
      `${codeDefinition}${code}\n}})`,
    )
    try {
      // top-level `this` is the global object, as in a script
      await execution.initModule.call(this.globalObject, ...argumentsValues)
    } catch (error: unknown) {
      throw injectCjsGlobals ? error : enhanceMissingCjsGlobalsError(error)
    } finally {
      execution.finish()
    }
  }

  /**
   * Evaluates a module of the module loader, synchronously if it has no top-level `await`.
   * @internal
   */
  runLinkedModule(
    context: ModuleRunnerContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
    topLevelAwait = false,
  ): void | Promise<void> {
    return this._otel.$('vitest.module.inline', (span) => {
      const { argumentsList, argumentsValues, injectCjsGlobals, cjsExports } =
        this._prepareInlinedModule(context, module, span, true)
      const codeDefinition = `'use strict';(${topLevelAwait ? 'async ' : ''}function(${argumentsList.join(',')}){{`
      const execution = this._compileInlinedModule(
        module,
        codeDefinition,
        `${codeDefinition}${code}\n}})`,
      )
      const fail = (error: unknown): never => {
        throw injectCjsGlobals ? error : enhanceMissingCjsGlobalsError(error, true)
      }
      let result: unknown
      try {
        // like in Node, `this` is `undefined` in an ES module and `module.exports` in a CommonJS module
        result = execution.initModule.call(cjsExports, ...argumentsValues)
      } catch (error: unknown) {
        execution.finish()
        return fail(error)
      }
      if (!topLevelAwait) {
        execution.finish()
        return
      }
      return Promise.resolve(result).then(
        () => execution.finish(),
        (error: unknown) => {
          execution.finish()
          return fail(error)
        },
      )
    })
  }

  /**
   * Creates the scope of a module of the module loader and runs only its export definitions,
   * the code must have `yield;` after them. The returned function runs the rest of the module.
   * @internal
   */
  instantiateLinkedModule(
    context: ModuleRunnerContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
  ): () => void {
    return this._otel.$('vitest.module.inline', (span) => {
      const { argumentsList, argumentsValues, injectCjsGlobals, cjsExports } =
        this._prepareInlinedModule(context, module, span, true)
      const codeDefinition = `'use strict';(function*(${argumentsList.join(',')}){{`
      const execution = this._compileInlinedModule(
        module,
        codeDefinition,
        `${codeDefinition}${code}\n}})`,
        'generator',
      )
      const fail = (error: unknown): never => {
        throw injectCjsGlobals ? error : enhanceMissingCjsGlobalsError(error, true)
      }
      let generator: Iterator<unknown>
      try {
        const created = execution.initModule.call(cjsExports, ...argumentsValues)
        if (!isIterator(created)) {
          throw new TypeError(`[vitest] "${module.id}" was not compiled as a generator.`)
        }
        generator = created
        generator.next()
      } catch (error: unknown) {
        return fail(error)
      } finally {
        execution.finish()
      }
      return () => {
        const finish = execution.measure()
        try {
          generator.next()
        } catch (error: unknown) {
          fail(error)
        } finally {
          finish()
        }
      }
    })
  }

  private _compileInlinedModule(
    module: Readonly<EvaluatedModuleNode>,
    codeDefinition: string,
    wrappedCode: string,
    // the cache of compiled scripts in the vm pools keeps one script for each form
    form = '',
  ): {
    initModule: (...args: unknown[]) => unknown
    finish: () => void
    measure: () => () => void
  } {
    const options = {
      // use original id for auto spy module (vi.mock(..., { spy: true }))
      filename: module.id.startsWith('mock:') ? module.id.slice(5) : module.id,
      lineOffset: 0,
      columnOffset: -codeDefinition.length,
    }

    // this will always be 1 element because it's cached after load
    const importer = module.importers.values().next().value

    // Initialize execution info in case worker exited before module evaluation finished
    this.options.moduleExecutionInfo?.set(options.filename, {
      duration: 0,
      selfTime: 0,
      startOffset: codeDefinition.length,
      importer,
    })

    const measure = () => {
      const finishModuleExecutionInfo = this.debug.startCalculateModuleExecutionInfo(
        options.filename,
        {
          startOffset: codeDefinition.length,
          importer,
        },
      )
      return () => {
        // moduleExecutionInfo needs to use Node filename instead of the normalized one
        // because we rely on this behaviour in coverage-v8, for example
        this.options.moduleExecutionInfo?.set(options.filename, finishModuleExecutionInfo())
      }
    }
    const finish = measure()

    try {
      const initModule = this.vm
        ? getVmInlineScript(
            this.options.getEnvironmentName?.() ?? '',
            form ? `${module.id}\0${form}` : module.id,
            wrappedCode,
            options,
          ).runInContext(this.vm.context)
        : vm.runInThisContext(wrappedCode, options)
      return { initModule, finish, measure }
    } catch (error) {
      finish()
      throw error
    }
  }

  private createRequire(url: string) {
    if (url.startsWith('data:')) {
      const _require = (id: string) => {
        throw new SyntaxError(
          `require() is not supported in virtual modules. Trying to call require("${id}") in ${url}`,
        )
      }
      _require.resolve = _require
      return _require
    }
    return this.vm ? this.vm.externalModulesExecutor.createRequire(url) : createRequire(url)
  }

  private shouldInterop(path: string, mod: any): boolean {
    if (this.options.interopDefault === false) {
      return false
    }
    // never interop ESM modules
    // TODO: should also skip for `.js` with `type="module"`
    return !path.endsWith('.mjs') && 'default' in mod
  }
}

export function createImportMetaEnvProxy(): ModuleRunnerImportMeta['env'] {
  // packages/vitest/src/node/plugins/index.ts:146
  const booleanKeys = ['DEV', 'PROD', 'SSR']
  return new Proxy(process.env, {
    get(_, key) {
      if (typeof key !== 'string') {
        return undefined
      }
      if (booleanKeys.includes(key)) {
        return !!process.env[key]
      }
      return process.env[key]
    },
    set(_, key, value) {
      if (typeof key !== 'string') {
        return true
      }

      if (booleanKeys.includes(key)) {
        process.env[key] = value ? '1' : ''
      } else {
        process.env[key] = value
      }

      return true
    },
  }) as ModuleRunnerImportMeta['env']
}

function updateStyle(id: string, css: string) {
  if (typeof document === 'undefined') {
    return
  }

  const element = document.querySelector(`[data-vite-dev-id="${id}"]`)
  if (element) {
    element.textContent = css
    return
  }

  const head = document.querySelector('head')
  const style = document.createElement('style')
  style.setAttribute('type', 'text/css')
  style.setAttribute('data-vite-dev-id', id)
  style.textContent = css
  head?.appendChild(style)
}

function removeStyle(id: string) {
  if (typeof document === 'undefined') {
    return
  }
  const sheet = document.querySelector(`[data-vite-dev-id="${id}"]`)
  if (sheet) {
    document.head.removeChild(sheet)
  }
}

function createHotContext() {
  return {
    data: {},
    accept: () => {},
    acceptExports: () => {},
    prune: () => {},
    dispose: () => {},
    decline: () => {},
    invalidate: () => {},
    on: () => {},
    off: () => {},
    send: () => {},
  }
}

const defaultClientStub = {
  injectQuery: (id: string) => id,
  createHotContext,
  updateStyle: () => {},
  removeStyle: () => {},
}

export function getDefaultRequestStubs(context?: vm.Context): Record<string, any> {
  if (!context) {
    const clientStub = {
      ...defaultClientStub,
      updateStyle,
      removeStyle,
    }
    return {
      '/@vite/client': clientStub,
    }
  }
  const clientStub = vm.runInContext(
    `(defaultClient) => ({ ...defaultClient, createHotContext: ${createHotContext.toString()}, updateStyle: ${updateStyle.toString()}, removeStyle: ${removeStyle.toString()} })`,
    context,
  )(defaultClientStub)
  return {
    '/@vite/client': clientStub,
  }
}

function exportAll(exports: any, sourceModule: any) {
  // #1120 when a module exports itself it causes
  // call stack error
  if (exports === sourceModule) {
    return
  }

  if (isPrimitive(sourceModule) || Array.isArray(sourceModule) || sourceModule instanceof Promise) {
    return
  }

  for (const key in sourceModule) {
    if (key !== 'default' && !(key in exports)) {
      try {
        defineExport(exports, key, () => sourceModule[key])
      } catch {}
    }
  }
}

// keep consistency with Vite on how exports are defined
function defineExport(exports: any, key: string | symbol, value: () => any) {
  Object.defineProperty(exports, key, {
    enumerable: true,
    configurable: true,
    get: value,
  })
}

export function isPrimitive(v: any): boolean {
  const isObject = typeof v === 'object' || typeof v === 'function'
  return !isObject || v == null
}

function interopModule(mod: any) {
  if (isPrimitive(mod)) {
    return {
      mod: { default: mod },
      defaultExport: mod,
    }
  }

  let defaultExport = 'default' in mod ? mod.default : mod

  if (!isPrimitive(defaultExport) && defaultExport.__esModule) {
    mod = defaultExport
    if ('default' in defaultExport) {
      defaultExport = defaultExport.default
    }
  }

  return { mod, defaultExport }
}

const CJS_GLOBALS_REFERENCE_ERROR_RE =
  /^(module|exports|require|__filename|__dirname) is not defined$/

const ESM_HINTS: Record<string, string> = {
  module: 'use "export" declarations instead of "module.exports"',
  exports: 'use "export" declarations instead of "exports"',
  require: 'use "import" declarations or "createRequire(import.meta.url)" instead of "require"',
  __filename: 'use "import.meta.filename" instead of "__filename"',
  __dirname: 'use "import.meta.dirname" instead of "__dirname"',
}

function enhanceMissingCjsGlobalsError(error: unknown, linked = false): unknown {
  if (error == null || typeof error !== 'object') {
    return error
  }
  const referenceError = error as { name?: unknown; message?: unknown; stack?: unknown }
  if (referenceError.name !== 'ReferenceError' || typeof referenceError.message !== 'string') {
    return error
  }
  // the message is anchored, so already enhanced errors are not enhanced twice
  const name = referenceError.message.match(CJS_GLOBALS_REFERENCE_ERROR_RE)?.[1]
  if (!name) {
    return error
  }
  const message =
    `${referenceError.message}\n\n` +
    `"${name}" is a CommonJS variable that is not available in ES modules${linked ? '' : ', and "injectCjsGlobals" is disabled'}. ` +
    `If this module is meant to be an ES module, ${ESM_HINTS[name]}. ` +
    `If it is meant to be a CommonJS module, use the ".cjs" file extension, set "type": "commonjs" in the nearest package.json, or externalize it with "server.deps.external".`
  if (typeof referenceError.stack === 'string') {
    referenceError.stack = referenceError.stack.replace(referenceError.message, message)
  }
  referenceError.message = message
  return error
}

const VALID_ID_PREFIX = `/@id/`
const NULL_BYTE_PLACEHOLDER = `__x00__`

export function wrapId(id: string): string {
  return id.startsWith(VALID_ID_PREFIX)
    ? id
    : VALID_ID_PREFIX + id.replace('\0', NULL_BYTE_PLACEHOLDER)
}

export function unwrapId(id: string): string {
  return id.startsWith(VALID_ID_PREFIX)
    ? id.slice(VALID_ID_PREFIX.length).replace(NULL_BYTE_PLACEHOLDER, '\0')
    : id
}
