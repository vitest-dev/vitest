import type { InspectOptions } from 'node:util'
import { syncBuiltinESMExports } from 'node:module'
import { inspect, types } from 'node:util'

export interface InspectOptionsStylized extends InspectOptions {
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
 * An object with the shape of a module namespace, but its properties stay configurable:
 * the module loader and `vi.spyOn` replace them.
 */
export function createModuleNamespace(): Record<string, any> {
  const namespace: Record<string, any> = Object.create(null)
  Object.defineProperty(namespace, Symbol.toStringTag, { value: 'Module' })
  // not writable, so `vi.mock` does not replace it with a mock function
  Object.defineProperty(namespace, inspect.custom, { value: inspectNamespace })
  return markModuleNamespace(namespace)
}

// `util.types.isModuleNamespaceObject` returns `true` for the object
export function markModuleNamespace<T extends object>(namespace: T): T {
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
export function inspectNamespace(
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
