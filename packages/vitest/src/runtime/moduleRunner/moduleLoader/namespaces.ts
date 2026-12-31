import type { ModuleInstance } from './instance'
import type { InspectOptionsStylized } from './namespace'
import { inspect } from 'node:util'
import { inspectNamespace, markModuleNamespace } from './namespace'

type Exports = Record<string, any>

/**
 * What the code of a module gets as the namespace of another module: `import * as ns`,
 * `export * as ns` and `import()`. The module loader keeps the exports in `instance.exports`,
 * and named imports read them from there.
 */
export interface ModuleNamespaces {
  get: (instance: ModuleInstance) => Exports
  // The namespace of `import defer`: the first read of an export calls `load`, which runs the
  // module. `names` are the exports of the module, if they are known before it runs
  createDeferred: (names: string[] | undefined, load: () => Exports) => Exports
  // the module ran or failed, its exports are final
  lock: (instance: ModuleInstance) => void
}

/**
 * The namespace is the object of the module loader, so `vi.spyOn` can replace an export
 * for every module that imports it.
 */
export const spyableNamespaces: ModuleNamespaces = {
  get: (instance) => instance.exports,
  lock() {},
  createDeferred(names, load) {
    const target: Record<string | symbol, any> = Object.create(null)
    const deferred = new DeferredExports(target, names, load, true)
    Object.defineProperty(target, Symbol.toStringTag, { value: 'Deferred Module' })
    // a log does not run the module
    Object.defineProperty(target, inspect.custom, {
      value: (depth: number, options: InspectOptionsStylized, nodeInspect: typeof inspect) =>
        deferred.exports
          ? inspectNamespace.call(deferred.exports, depth, options, nodeInspect)
          : options.stylize('[Deferred Module]', 'special'),
    })
    deferred.addKnownNames()
    return markModuleNamespace(
      new Proxy(target, {
        ...createDeferredTraps(target, deferred),
        defineProperty: (_, key, descriptor) =>
          Reflect.defineProperty(isDeferredExport(key) ? deferred.read() : target, key, descriptor),
        deleteProperty: (_, key) =>
          (!isDeferredExport(key) || Reflect.deleteProperty(deferred.read(), key)) &&
          Reflect.deleteProperty(target, key),
      }),
    )
  },
}

// a promise that resolves with the namespace reads "then"
export function isDeferredExport(key: string | symbol): key is string {
  return typeof key === 'string' && key !== 'then'
}

/**
 * The exports of a deferred module. A proxy can report only the keys of its target if the target
 * is not extensible, so the target has the names too.
 */
export class DeferredExports {
  exports: Exports | undefined

  constructor(
    private target: object,
    private names: string[] | undefined,
    private load: () => Exports,
    readonly configurable: boolean,
  ) {}

  get hasKnownNames(): boolean {
    return !!this.names
  }

  read(): Exports {
    if (!this.exports) {
      this.exports = this.load()
      if (!this.names) {
        this.addNames(Object.keys(this.exports))
      }
    }
    return this.exports
  }

  addKnownNames(): void {
    if (this.names) {
      this.addNames(this.names)
    }
  }

  private addNames(names: string[]): void {
    for (const name of names) {
      if (isDeferredExport(name)) {
        Object.defineProperty(this.target, name, {
          value: undefined,
          writable: true,
          enumerable: true,
          configurable: this.configurable,
        })
      }
    }
    Object.preventExtensions(this.target)
  }
}

export function createDeferredTraps(
  target: Record<string | symbol, any>,
  deferred: DeferredExports,
): ProxyHandler<Exports> {
  return {
    get: (_, key) => (isDeferredExport(key) ? deferred.read()[key] : target[key]),
    has: (_, key) => (isDeferredExport(key) ? key in deferred.read() : key in target),
    set: () => false,
    ownKeys() {
      deferred.read()
      return Reflect.ownKeys(target)
    },
    getOwnPropertyDescriptor(_, key) {
      if (!isDeferredExport(key)) {
        return Reflect.getOwnPropertyDescriptor(target, key)
      }
      const exports = deferred.read()
      return key in exports
        ? {
            value: exports[key],
            writable: true,
            enumerable: true,
            configurable: deferred.configurable,
          }
        : undefined
    },
    setPrototypeOf: (_, prototype) => prototype === null,
    preventExtensions() {
      if (!deferred.hasKnownNames) {
        deferred.read()
      }
      return true
    },
  }
}
