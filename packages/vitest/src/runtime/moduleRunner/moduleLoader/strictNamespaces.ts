import type { ModuleInstance } from './instance'
import type { ModuleNamespaces } from './namespaces'
import { getNames, hasKnownNames } from './exports'
import { markModuleNamespace } from './namespace'
import { createDeferredTraps, DeferredExports, isDeferredExport } from './namespaces'

type Exports = Record<string, any>

/**
 * The namespaces follow ECMAScript: other code cannot change them, and every operation that
 * reads an export throws before the export has a value.
 */
export class StrictNamespaces implements ModuleNamespaces {
  private namespaces = new WeakMap<ModuleInstance, { namespace: Exports; lock: () => void }>()

  get(instance: ModuleInstance): Exports {
    // the exports of a CommonJS module are not bindings
    if (instance.record.commonjs) {
      return instance.exports
    }
    let created = this.namespaces.get(instance)
    if (!created) {
      const { exports, record, status } = instance
      created = createStrictNamespace(exports, hasKnownNames(record) ? getNames(record) : undefined)
      this.namespaces.set(instance, created)
      if (status === 'evaluated' || status === 'failed') {
        created.lock()
      }
    }
    return created.namespace
  }

  lock(instance: ModuleInstance): void {
    this.namespaces.get(instance)?.lock()
  }

  createDeferred(names: string[] | undefined, load: () => Exports): Exports {
    const target: Exports = Object.create(null)
    const deferred = new DeferredExports(
      target,
      names,
      () => {
        const exports = load()
        copyExports(target, exports)
        return exports
      },
      false,
    )
    Object.defineProperty(target, Symbol.toStringTag, { value: 'Deferred Module' })
    deferred.addKnownNames()
    return markModuleNamespace(
      new Proxy(target, {
        ...createDeferredTraps(target, deferred),
        defineProperty(_, key, descriptor) {
          if (!isDeferredExport(key)) {
            return Reflect.defineProperty(target, key, descriptor)
          }
          const exports = deferred.read()
          return key in exports && isSameExport(descriptor, () => exports[key])
        },
        deleteProperty: (_, key) =>
          isDeferredExport(key) ? !(key in deferred.read()) : Reflect.deleteProperty(target, key),
      }),
    )
  }
}

// `names` are the exports of the module, if they are known before it runs
function createStrictNamespace(
  exports: Exports,
  names: string[] | undefined,
): { namespace: Exports; lock: () => void } {
  const target: Record<string | symbol, any> = Object.create(null)
  Object.defineProperty(target, Symbol.toStringTag, { value: 'Module' })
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
      return has(key)
        ? {
            value: exports[key],
            writable: true,
            enumerable: true,
            // a proxy can report only the keys of its target as not configurable
            configurable: !isLocked(),
          }
        : undefined
    },
    defineProperty: (_, key, descriptor) =>
      typeof key === 'string'
        ? has(key) && isSameExport(descriptor, () => exports[key])
        : Object.hasOwn(target, key) && Reflect.defineProperty(target, key, descriptor),
    deleteProperty: (_, key) => (typeof key === 'string' ? !has(key) : !(key in target)),
    setPrototypeOf: (_, prototype) => prototype === null,
    preventExtensions: isLocked,
  })
  return {
    namespace: markModuleNamespace(namespace),
    lock() {
      if (!isLocked()) {
        addNames(target, Object.keys(exports))
      }
      copyExports(target, exports)
    },
  }
}

function addNames(target: object, names: string[]): void {
  for (const name of names) {
    Object.defineProperty(target, name, { value: undefined, writable: true, enumerable: true })
  }
  Object.preventExtensions(target)
}

// `util.inspect` prints the target of a proxy
function copyExports(target: Exports, exports: Exports): void {
  for (const name of Object.keys(target)) {
    try {
      target[name] = exports[name]
    } catch {
      // the module failed
    }
  }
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
