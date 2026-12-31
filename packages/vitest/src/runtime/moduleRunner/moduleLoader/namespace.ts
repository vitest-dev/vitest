import type { InspectOptions } from 'node:util'
import { syncBuiltinESMExports } from 'node:module'
import { inspect, types } from 'node:util'

interface InspectOptionsStylized extends InspectOptions {
  stylize: (text: string, styleType: string) => string
}

const namespaces = new WeakSet<object>()
const uninitialized = {
  [inspect.custom]: (_depth: number, options: InspectOptionsStylized) =>
    options.stylize('<uninitialized>', 'special'),
}
let patched = false

export const isNativeModuleNamespace: (value: unknown) => boolean = types.isModuleNamespaceObject

/**
 * An object with the shape of a module namespace, but its properties stay configurable,
 * so `vi.spyOn` can replace them.
 */
export function createModuleNamespace(): Record<string, any> {
  const namespace: Record<string, any> = Object.create(null)
  Object.defineProperty(namespace, Symbol.toStringTag, { value: 'Module' })
  // not writable, so `vi.mock` does not replace it with a mock function
  Object.defineProperty(namespace, inspect.custom, { value: inspectNamespace })
  namespaces.add(namespace)
  return namespace
}

/**
 * The namespace of `import defer`: the first read of an export calls `load`, which runs the module.
 * `names` are the exports of the module, if they are known before it runs.
 */
export function createDeferredNamespace(
  names: string[] | undefined,
  load: () => Record<string, any>,
): Record<string, any> {
  // the proxy can only report the keys of a target that is not extensible
  const target: Record<string | symbol, any> = Object.create(null)
  let exports: Record<string, any> | undefined
  const addNames = (names: string[]) => {
    for (const name of names) {
      if (name !== 'then') {
        Object.defineProperty(target, name, {
          value: undefined,
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }
    }
    Object.preventExtensions(target)
  }
  const read = () => {
    if (!exports) {
      exports = load()
      if (!names) {
        addNames(Object.keys(exports))
      }
    }
    return exports
  }
  Object.defineProperty(target, Symbol.toStringTag, { value: 'Deferred Module' })
  // a log does not run the module
  Object.defineProperty(target, inspect.custom, {
    value: (depth: number, options: InspectOptionsStylized, nodeInspect: typeof inspect) =>
      exports
        ? inspectNamespace.call(exports, depth, options, nodeInspect)
        : options.stylize('[Deferred Module]', 'special'),
  })
  if (names) {
    addNames(names)
  }
  // a promise that resolves with the namespace reads "then"
  const isExport = (key: string | symbol): key is string =>
    typeof key === 'string' && key !== 'then'
  const namespace = new Proxy(target, {
    get: (_, key) => (isExport(key) ? read()[key] : target[key]),
    has: (_, key) => (isExport(key) ? key in read() : key in target),
    set: () => false,
    ownKeys: () => {
      read()
      return Reflect.ownKeys(target)
    },
    getOwnPropertyDescriptor(_, key) {
      if (!isExport(key)) {
        return Reflect.getOwnPropertyDescriptor(target, key)
      }
      const exports = read()
      return key in exports
        ? { value: exports[key], writable: true, enumerable: true, configurable: true }
        : undefined
    },
    // like the other namespaces, `vi.spyOn` can replace an export
    defineProperty: (_, key, descriptor) =>
      Reflect.defineProperty(isExport(key) ? read() : target, key, descriptor),
    deleteProperty: (_, key) =>
      isExport(key)
        ? Reflect.deleteProperty(read(), key) && Reflect.deleteProperty(target, key)
        : Reflect.deleteProperty(target, key),
    setPrototypeOf: (_, prototype) => prototype === null,
    preventExtensions() {
      if (!names) {
        read()
      }
      return true
    },
  })
  namespaces.add(namespace)
  return namespace
}

/**
 * `util.types.isModuleNamespaceObject` also returns `true` for the namespaces of the module loader.
 */
export function patchModuleNamespaceCheck(): void {
  if (patched) {
    return
  }
  patched = true
  Object.defineProperty(types, 'isModuleNamespaceObject', {
    value: (value: unknown) =>
      isNativeModuleNamespace(value) ||
      (typeof value === 'object' && value !== null && namespaces.has(value)),
  })
  // ES modules that import `node:util/types` get the new function too
  syncBuiltinESMExports()
}

// the output of `util.inspect` for a module namespace
function inspectNamespace(
  this: Record<string, any>,
  depth: number,
  options: InspectOptionsStylized,
  nodeInspect: typeof inspect,
): string {
  if (depth < 0) {
    return options.stylize('[Object: null prototype] [Module]', 'special')
  }
  const keys = Object.keys(this)
  if (!keys.length) {
    return '[Module: null prototype] {  }'
  }
  const values: Record<string, unknown> = Object.create(null)
  for (const key of keys) {
    try {
      values[key] = this[key]
    } catch (error) {
      // the error can come from another realm in the vm pools
      if (
        typeof error !== 'object' ||
        error === null ||
        !('name' in error) ||
        error.name !== 'ReferenceError'
      ) {
        throw error
      }
      values[key] = uninitialized
    }
  }
  return nodeInspect(values, { ...options, depth }).replace(
    /^\[Object: null prototype\]/,
    '[Module: null prototype]',
  )
}
