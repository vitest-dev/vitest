import type { ModuleInstance } from './instance'
import type { InspectOptionsStylized } from './namespace'
import { inspect } from 'node:util'
import { getNames, hasKnownNames } from './exports'
import { inspectNamespace, markModuleNamespace } from './namespace'

type Exports = Record<string, any>
type Target = Record<string | symbol, any>

interface CreatedNamespace {
  namespace: Exports
  // the exports of the module are final
  lock: () => void
}

// the objects behind the namespaces, the named imports of every module read them
const spyTargets = new WeakMap<object, () => Exports>()

/**
 * The namespaces follow ECMAScript, so other code cannot change them. `vi.spyOn` is an exception:
 * it replaces the export in the object behind the namespace.
 */
export function getSpyTarget(object: object): object {
  return spyTargets.get(object)?.() ?? object
}

/**
 * What the code of a module gets as the namespace of another module: `import * as ns`,
 * `export * as ns` and `import()`. The module loader keeps the exports in `instance.exports`,
 * and named imports read them from there.
 */
export class ModuleNamespaces {
  private created = new WeakMap<ModuleInstance, CreatedNamespace>()

  get(instance: ModuleInstance): Exports {
    // the exports of a CommonJS module are not bindings
    if (instance.record.commonjs) {
      return instance.exports
    }
    let created = this.created.get(instance)
    if (!created) {
      const { exports, record, status } = instance
      created = createNamespace(exports, hasKnownNames(record) ? getNames(record) : undefined)
      this.created.set(instance, created)
      if (status === 'evaluated' || status === 'failed') {
        created.lock()
      }
    }
    return created.namespace
  }

  lock(instance: ModuleInstance): void {
    this.created.get(instance)?.lock()
  }
}

// `names` are the exports of the module, if they are known before it runs
function createNamespace(exports: Exports, names: string[] | undefined): CreatedNamespace {
  const target: Target = Object.create(null)
  Object.defineProperty(target, Symbol.toStringTag, { value: 'Module' })
  defineInspect(target, (...args) => inspectNamespace.call(exports, ...args))
  if (names) {
    addNames(target, names)
  }
  const isLocked = () => !Object.isExtensible(target)
  const has = (key: string) => (isLocked() ? Object.hasOwn(target, key) : key in exports)
  const namespace = new Proxy(target, {
    get: (_, key) => (typeof key === 'string' && has(key) ? exports[key] : target[key]),
    has: (_, key) => (typeof key === 'string' ? has(key) : key in target),
    set: () => false,
    ownKeys: () => [...(isLocked() ? [] : Object.keys(exports)), ...Reflect.ownKeys(target)],
    getOwnPropertyDescriptor(_, key) {
      if (typeof key !== 'string') {
        return Reflect.getOwnPropertyDescriptor(target, key)
      }
      // a proxy can report only the keys of its target as not configurable
      return has(key) ? { ...getDescriptor(exports, key), configurable: !isLocked() } : undefined
    },
    defineProperty: (_, key, descriptor) =>
      typeof key === 'string'
        ? has(key) && isSameExport(descriptor, () => exports[key])
        : Object.hasOwn(target, key) && Reflect.defineProperty(target, key, descriptor),
    deleteProperty: (_, key) => (typeof key === 'string' ? !has(key) : !(key in target)),
    setPrototypeOf: (_, prototype) => prototype === null,
    preventExtensions: isLocked,
  })
  spyTargets.set(namespace, () => exports)
  return {
    namespace: markModuleNamespace(namespace),
    lock() {
      if (!isLocked()) {
        addNames(target, Object.keys(exports))
      }
    },
  }
}

// a promise that resolves with the namespace reads "then"
const isExport = (key: string | symbol): key is string => typeof key === 'string' && key !== 'then'

/**
 * The namespace of `import defer`: the first read of an export calls `load`, which runs the module.
 * `names` are the exports of the module, if they are known before it runs.
 */
export function createDeferredNamespace(names: string[] | undefined, load: () => Exports): Exports {
  const target: Target = Object.create(null)
  let exports: Exports | undefined
  const read = () => {
    if (!exports) {
      exports = load()
      if (!names) {
        addNames(target, Object.keys(exports).filter(isExport))
      }
    }
    return exports
  }
  Object.defineProperty(target, Symbol.toStringTag, { value: 'Deferred Module' })
  // a log does not run the module
  defineInspect(target, (depth, options, nodeInspect) =>
    exports
      ? inspectNamespace.call(exports, depth, options, nodeInspect)
      : options.stylize('[Deferred Module]', 'special'),
  )
  if (names) {
    addNames(target, names.filter(isExport))
  }
  const namespace = new Proxy(target, {
    get: (_, key) => (isExport(key) ? read()[key] : target[key]),
    has: (_, key) => (isExport(key) ? key in read() : key in target),
    set: () => false,
    ownKeys() {
      read()
      return Reflect.ownKeys(target)
    },
    getOwnPropertyDescriptor(_, key) {
      if (!isExport(key)) {
        return Reflect.getOwnPropertyDescriptor(target, key)
      }
      const exports = read()
      return key in exports ? { ...getDescriptor(exports, key), configurable: false } : undefined
    },
    defineProperty(_, key, descriptor) {
      if (!isExport(key)) {
        return Reflect.defineProperty(target, key, descriptor)
      }
      const exports = read()
      return key in exports && isSameExport(descriptor, () => exports[key])
    },
    deleteProperty: (_, key) =>
      isExport(key) ? !(key in read()) : Reflect.deleteProperty(target, key),
    setPrototypeOf: (_, prototype) => prototype === null,
    preventExtensions() {
      if (!names) {
        read()
      }
      return true
    },
  })
  spyTargets.set(namespace, read)
  return markModuleNamespace(namespace)
}

// a proxy can report only the keys of its target if the target is not extensible
function addNames(target: Target, names: string[]): void {
  for (const name of names) {
    Object.defineProperty(target, name, { value: undefined, writable: true, enumerable: true })
  }
  Object.preventExtensions(target)
}

// Node.js prints the target of a proxy, so the target has the function
function defineInspect(
  target: Target,
  value: (depth: number, options: InspectOptionsStylized, nodeInspect: typeof inspect) => string,
): void {
  Object.defineProperty(target, inspect.custom, { value })
}

function getDescriptor(exports: Exports, key: string): PropertyDescriptor {
  return { value: exports[key], writable: true, enumerable: true }
}

// like [[DefineOwnProperty]] of a module namespace, the call succeeds if it changes nothing
function isSameExport(descriptor: PropertyDescriptor, getValue: () => unknown): boolean {
  return (
    descriptor.configurable !== true &&
    descriptor.enumerable !== false &&
    descriptor.writable !== false &&
    !('get' in descriptor || 'set' in descriptor) &&
    (!('value' in descriptor) || Object.is(descriptor.value, getValue()))
  )
}
