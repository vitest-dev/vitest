import type { ModuleRunnerImportMeta } from 'vite/module-runner'
import type { ExternalModulesExecutor } from '../external-executor'
import { createRequire, isBuiltin } from 'node:module'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { isPrimitive } from '@vitest/utils/helpers'

const isWindows = process.platform === 'win32'

export interface VitestVmOptions {
  context: vm.Context
  externalModulesExecutor: ExternalModulesExecutor
}

// the globals of the context that runs the modules
export interface InteropPrimitives {
  Proxy: typeof Proxy
  Reflect: typeof Reflect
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

export function toImportUrl(id: string): string {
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

export function createModuleRequire(
  url: string,
  vmOptions: VitestVmOptions | undefined,
): NodeJS.Require | ((id: string) => never) {
  // on Windows, a virtual module like `/@virtual` has a file url without a drive letter
  const isVirtual = isWindows && /^file:\/\/\/(?![a-z]:)/i.test(url)
  if (isVirtual || url.startsWith('data:')) {
    const _require = (id: string): never => {
      throw new SyntaxError(
        `require() is not supported in virtual modules. Trying to call require("${id}") in ${url}`,
      )
    }
    _require.resolve = _require
    return _require
  }
  return vmOptions ? vmOptions.externalModulesExecutor.createRequire(url) : createRequire(url)
}

export function applyImportMetaDefines(
  meta: ModuleRunnerImportMeta,
  globalObject: Record<string, any>,
): void {
  // `import.meta` defines evaluated by the runtime defines script;
  // `import.meta.env.*` entries are applied through `process.env` instead
  const metaDefines = globalObject.__vitest_worker__?.metaDefines
  if (!metaDefines) {
    return
  }
  for (const key in metaDefines) {
    const segments = key.split('.')
    let target: any = meta
    for (let i = 0; i < segments.length - 1; i++) {
      target = target[segments[i]] || (target[segments[i]] = {})
    }
    target[segments[segments.length - 1]] = metaDefines[key]
  }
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

// the default export of a CommonJS module with `__esModule` is `module.exports.default`,
// and a named import can read it too
export function createInteropProxy(namespace: any, primitives: InteropPrimitives): any {
  const { mod, defaultExport } = interopModule(namespace)
  const { Proxy, Reflect } = primitives

  return new Proxy(mod, {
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

export function enhanceMissingCjsGlobalsError(error: unknown, reason = ''): unknown {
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
    `"${name}" is a CommonJS variable that is not available in ES modules${reason}. ` +
    `If this module is meant to be an ES module, ${ESM_HINTS[name]}. ` +
    `If it is meant to be a CommonJS module, use the ".cjs" file extension, set "type": "commonjs" in the nearest package.json, or externalize it with "server.deps.external".`
  if (typeof referenceError.stack === 'string') {
    referenceError.stack = referenceError.stack.replace(referenceError.message, message)
  }
  referenceError.message = message
  return error
}
