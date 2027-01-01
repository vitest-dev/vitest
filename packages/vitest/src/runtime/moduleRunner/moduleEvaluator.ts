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
import type { VitestVmOptions } from './evaluatorUtils'
import type { ModuleExecutionInfo } from './moduleDebug'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  ssrDynamicImportKey,
  ssrExportAllKey,
  ssrImportKey,
  ssrImportMetaKey,
  ssrModuleExportsKey,
} from 'vite/module-runner'
import { Traces } from '../../utils/traces'
import {
  applyImportMetaDefines,
  createImportMetaEnvProxy,
  createInteropProxy,
  createModuleRequire,
  enhanceMissingCjsGlobalsError,
  getDefaultRequestStubs,
  toImportUrl,
} from './evaluatorUtils'
import { ModuleDebug } from './moduleDebug'

// Compiled scripts of inlined modules, shared across vm contexts: vm pools
// evaluate every module again in each fresh context, but the compiled script
// holds no per-context state (Vite rewrites dynamic imports to
// `__vite_ssr_dynamic_import__`, and the callback for the remaining ones, like
// `import()` inside `new Function`, is static) — only its evaluation has to
// happen per context. Keyed by module id
// (`mock:` ids stay distinct from their originals) and Vite environment: one
// worker can run files of different environments, which transform the same id
// differently.
const vmInlineScriptCache = new Map<string, vm.Script>()

function getVmInlineScript(
  environment: string,
  id: string,
  url: string,
  wrappedCode: string,
  options: vm.ScriptOptions,
): vm.Script {
  const key = `${environment}:${id}`
  let script = vmInlineScriptCache.get(key)
  if (!script) {
    script = new vm.Script(wrappedCode, options)
    // @ts-expect-error the referencer of dynamic imports from this script
    script.identifier = url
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

  async runExternalModule(id: string): Promise<any> {
    if (id in this.stubs) {
      return this.stubs[id]
    }

    const file = toImportUrl(id)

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

    if (!this.shouldInterop(file, namespace)) {
      return namespace
    }

    return createInteropProxy(namespace, this.primitives)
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

    const require = createModuleRequire(context[ssrImportMetaKey].url, this.vm)

    return {
      exports: cjsExports,
      module: moduleProxy,
      require,
      __filename: context[ssrImportMetaKey].filename,
      __dirname: context[ssrImportMetaKey].dirname,
    }
  }

  private async _runInlinedModule(
    context: ModuleRunnerContext,
    code: string,
    module: Readonly<EvaluatedModuleNode>,
    span: Span,
  ): Promise<any> {
    const meta = context[ssrImportMetaKey]
    meta.env = this.env

    const globalNamespace = this.vm?.context || globalThis
    applyImportMetaDefines(meta, globalNamespace)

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

    if ('__rolldown_runtime__' in context && context.__rolldown_runtime__) {
      argumentsList.push('__rolldown_runtime__')
      argumentsValues.push(context.__rolldown_runtime__)
    }

    // TODO@discuss switch the default in Vitest 6(?)
    // backwards compat for vite-node
    const injectCjsGlobals =
      this.options.injectCjsGlobals !== false ||
      // the module type is provided by the server only when `injectCjsGlobals` is disabled.
      // CommonJS modules always receive these variables because they are part
      // of the module scope, without them the module cannot be evaluated at all
      (module.meta as VitestFetchResult | undefined)?.moduleType === 'cjs'

    if (injectCjsGlobals) {
      const cjsGlobals = this._createCJSGlobals(context, module, span)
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

    // add 'use strict' since ESM enables it by default.
    // V8 compiles a function in parentheses eagerly, so the module code is parsed once
    const codeDefinition = `'use strict';(async function(${argumentsList.join(',')}){{`
    const wrappedCode = `${codeDefinition}${code}\n}})`
    const options = {
      // use original id for auto spy module (vi.mock(..., { spy: true }))
      filename: module.id.startsWith('mock:') ? module.id.slice(5) : module.id,
      lineOffset: 0,
      columnOffset: -codeDefinition.length,
      importModuleDynamically: this.vm?.externalModulesExecutor.scriptImportModuleDynamically,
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

    const finishModuleExecutionInfo = this.debug.startCalculateModuleExecutionInfo(
      options.filename,
      {
        startOffset: codeDefinition.length,
        importer,
      },
    )

    try {
      const initModule = this.vm
        ? getVmInlineScript(
            this.options.getEnvironmentName?.() ?? '',
            module.id,
            meta.url,
            wrappedCode,
            options,
          ).runInContext(this.vm.context)
        : vm.runInThisContext(wrappedCode, options)

      // top-level `this` is the global object, as in a script
      await initModule.call(this.globalObject, ...argumentsValues)
    } catch (error: unknown) {
      if (!injectCjsGlobals) {
        throw enhanceMissingCjsGlobalsError(error, ', and "injectCjsGlobals" is disabled')
      }
      throw error
    } finally {
      // moduleExecutionInfo needs to use Node filename instead of the normalized one
      // because we rely on this behaviour in coverage-v8, for example
      this.options.moduleExecutionInfo?.set(options.filename, finishModuleExecutionInfo())
    }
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
