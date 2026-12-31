import type { EvaluatedModuleNode } from 'vite/module-runner'
import type { LoaderExternal } from '../../../types/moduleLoader'
import type { GetterTracker } from '../../getter-tracker'
import type { LoaderEvaluator } from './evaluator'
import { isPrimitive } from '@vitest/utils/helpers'
import {
  exportsName,
  findStarSource,
  getAmbiguousNames,
  getNames,
  hasKnownNames,
  isCircularStar,
} from './exports'
import { createModuleNamespace } from './namespace'
import { isExternal, ModuleRecord } from './record'

const placeholders = new WeakSet<() => unknown>()
// the instance of each namespace, `export *` links to it and benchmark mode reports its module
const owners = new WeakMap<object, ModuleInstance>()

/**
 * What a module instance needs from the module loader that created it.
 */
export interface InstanceHost {
  // a read of an export runs a lazy module that did not run
  evaluateAtRead: (instance: ModuleInstance) => void
  // the instance of an import of the module, the import does not run
  getImportInstance: (record: ModuleRecord, importer: ModuleInstance) => ModuleInstance
  // what other code gets as the namespace of the module
  toNamespace: (exports: any) => any
  // the exports of the module are final
  lockNamespace: (instance: ModuleInstance) => void
  // the namespace of an `import defer`, the import does not run
  getDeferredImport: (importer: ModuleInstance, index: number) => unknown
  // the namespace of an external, if it is loaded
  getExternalNamespace: (
    external: LoaderExternal,
    importer: ModuleInstance,
  ) => Record<string, any> | undefined
  // creates the scope of the module and runs only its export definitions
  instantiate: (instance: ModuleInstance) => void
  // counts the reads of export getters in benchmark mode
  getterTracker: () => GetterTracker | undefined
}

/**
 * A module of one module loader: its state and its namespace object.
 * `vi.resetModules` makes new instances of the same records.
 */
export class ModuleInstance {
  readonly exports: Record<string, any> = createModuleNamespace()
  status: 'linked' | 'evaluating' | 'evaluated' | 'failed' = 'linked'
  error: unknown = undefined
  promise: Promise<Record<string, any>> | undefined = undefined
  walked = false
  walking = false
  // the version of the selection that the walk saw
  walkVersion: number | undefined = undefined
  // the async modules of the walk did not finish yet
  walkPromise: Promise<Record<string, any>> | undefined = undefined
  // the module that requested the evaluation, it finds cycles of async modules
  parent: ModuleInstance | undefined = undefined
  // the first module that ran in the cycle of this module, if the cycle has top-level `await`
  cycleRoot: ModuleInstance | undefined = undefined
  // the namespace for `import defer`, a CommonJS module has another one for importers in node mode
  deferredNamespaces: Map<boolean, Record<string, any>> | undefined = undefined
  // a module with hoisted mocks checks its graph after the mocks register
  linkChecked = false
  // the getters of the exports, if a read during the walk created the scope of the module
  getters: Map<string, () => unknown> | undefined = undefined
  // runs the module after the scope was created
  resume: (() => void | Promise<void>) | undefined = undefined
  // the code of the module runs or ran, before that the module can wait for its imports
  started = false
  // the `export *` source of each name, if the names of the module are not known before it runs
  private starSources: Map<string, any> | undefined = undefined
  // the namespace of each `export *` by the index of its import, after its line ran.
  // The names of a lazy module link to it when they are read
  private starNamespaces: Map<number, Record<string, any>> | undefined = undefined
  private ambiguousNames: Set<string> | undefined = undefined
  private hasPlaceholders = true
  // `export *` added a name that the analysis does not have
  private isUnsorted = false

  constructor(
    private host: InstanceHost,
    readonly record: ModuleRecord,
    readonly node: EvaluatedModuleNode,
    // the evaluator of the runner that requested the module first
    readonly evaluator: LoaderEvaluator,
    // the instances of the modules that this module imports, `vi.resetModules` starts a new map
    readonly scope: Map<ModuleRecord, ModuleInstance>,
  ) {
    if (record.lazy) {
      this.definePlaceholders()
      // like a module namespace, it has every name before the module runs
      Object.preventExtensions(this.exports)
      owners.set(this.exports, this)
      return
    }
    // the code of the other modules starts now and defines all exports first, in sorted order
    this.hasPlaceholders =
      hasKnownNames(record) && (record.async || !!record.reexports || !!record.exports?.star.length)
    if (this.hasPlaceholders) {
      for (const name of getNames(record)) {
        // a module in a cycle reads the binding before this module or the line of `export *` runs
        const get = () =>
          this.linkStarName(name) ? Reflect.get(this.exports, name) : this.readBeforeRun(name)
        placeholders.add(get)
        this.define(name, get)
      }
      // a mock of the source of `export *` can have other names
      if (!record.exports?.star.length) {
        Object.preventExtensions(this.exports)
      }
    }
    if (!this.hasPlaceholders && hasKnownNames(record) && !getNames(record).length) {
      Object.preventExtensions(this.exports)
    }
    if (record.reexports) {
      // until the line of the import runs, a re-export reads the binding of the module that declares it
      for (const [index, names] of record.reexports) {
        for (const [name, imported] of names) {
          this.define(
            name,
            this.track(name, () => this.readImportBinding(index, imported), index, imported),
          )
        }
      }
    }
    owners.set(this.exports, this)
  }

  private define(name: string, get: () => unknown): void {
    Object.defineProperty(this.exports, name, { enumerable: true, configurable: true, get })
  }

  // the evaluation replaces every placeholder with the getter of the binding
  private definePlaceholders(): void {
    const names = getNames(this.record)
    for (let index = 0; index < names.length; index++) {
      const get = createPlaceholder(this, names[index])
      placeholders.add(get)
      this.define(names[index], get)
    }
  }

  // the value of an export of a lazy module at a read
  readPlaceholder(name: string): unknown {
    if (this.status === 'linked') {
      // a module in a cycle reads the binding before this module runs
      if (this.walking) {
        return this.readBeforeRun(name)
      }
      this.host.evaluateAtRead(this)
    } else if (this.status === 'failed') {
      throw this.error
    }
    const descriptor = Reflect.getOwnPropertyDescriptor(this.exports, name)
    if (!descriptor || (descriptor.get && placeholders.has(descriptor.get))) {
      // a module in a cycle reads the binding while this module runs
      return this.linkStarName(name) ? Reflect.get(this.exports, name) : this.readBeforeRun(name)
    }
    return Reflect.get(this.exports, name)
  }

  // like ES modules, the scope of a module exists before it runs: a function declaration has its
  // value, a `let` binding throws, and a re-export reads the binding of the module that declares it
  private readBeforeRun(name: string): unknown {
    const exports = this.record.exports
    if (!exports) {
      return undefined
    }
    const origin =
      exports.from && Object.hasOwn(exports.from, name) ? exports.from[name] : undefined
    if (origin) {
      return this.readImportBinding(origin[0], origin[1])
    }
    if (exports.names.includes(name)) {
      if (!this.started && !this.resume) {
        this.host.instantiate(this)
      }
      if (this.getters) {
        return this.getters.get(name)?.()
      }
      const getter = Reflect.getOwnPropertyDescriptor(this.exports, name)?.get
      return getter && placeholders.has(getter) ? undefined : Reflect.get(this.exports, name)
    }
    for (const index of exports.star) {
      const target = this.record.targets[index]
      if (target instanceof ModuleRecord) {
        const source = this.host.getImportInstance(target, this)
        const exported = hasKnownNames(target) ? exportsName(target, name) : name in source.exports
        if (exported && !isCircularStar(this.record, target, name)) {
          return source.readBinding(name)
        }
      } else if (isExternal(target)) {
        const namespace = this.host.getExternalNamespace(target, this)
        if (namespace && name in namespace) {
          return namespace[name]
        }
      }
    }
    return undefined
  }

  // like the link of ES modules, a re-export reads the binding in the module that declares it,
  // also before the line of the import runs. `null` reads the namespace
  private readImportBinding(index: number, name: string | null): unknown {
    if (this.record.defer?.has(index)) {
      return this.host.getDeferredImport(this, index)
    }
    const target = this.record.targets[index]
    if (target instanceof ModuleRecord) {
      const source = this.host.getImportInstance(target, this)
      return name === null ? this.host.toNamespace(source.exports) : source.readBinding(name)
    }
    if (isExternal(target)) {
      const namespace = this.host.getExternalNamespace(target, this)
      return namespace && (name === null ? namespace : namespace[name])
    }
    return undefined
  }

  // like the binding of an ES module that did not run yet
  // oxlint-disable-next-line no-unused-private-class-members
  private readBinding(name: string): unknown {
    return this.status === 'linked' ? this.readBeforeRun(name) : Reflect.get(this.exports, name)
  }

  // like the link of ES modules, a name of `export *` reads the source module, once the line
  // of its import ran
  private linkStarName(name: string): boolean {
    const namespaces = this.starNamespaces
    const exports = this.record.exports
    if (!namespaces || !exports || exports.names.includes(name)) {
      return false
    }
    const index = findStarSource(this.record, name)
    const namespace = index === undefined ? undefined : namespaces.get(index)
    if (!namespace) {
      return false
    }
    this.define(
      name,
      this.track(name, () => namespace[name], namespace),
    )
    return true
  }

  // the names that the module did not define, the names of linked `export *` stay
  private removePlaceholders(): void {
    const record = this.record
    const exports = record.exports
    const namespaces = this.starNamespaces
    const names =
      namespaces && exports && namespaces.size === exports.star.length
        ? exports.names
        : getNames(record)
    for (let index = 0; index < names.length; index++) {
      const name = names[index]
      const getter = Reflect.getOwnPropertyDescriptor(this.exports, name)?.get
      if (!getter || !placeholders.has(getter)) {
        continue
      }
      const source =
        namespaces && exports && !exports.names.includes(name)
          ? findStarSource(record, name)
          : undefined
      if (source === undefined || !namespaces?.has(source)) {
        Reflect.deleteProperty(this.exports, name)
      }
    }
  }

  /**
   * The code of the module defines its exports: pairs of a name and its getter.
   */
  defineExports(definitions: (string | (() => unknown))[]): void {
    for (let index = 0; index < definitions.length; index += 2) {
      const name = definitions[index]
      const getter = definitions[index + 1]
      if (typeof name !== 'string' || typeof getter !== 'function') {
        continue
      }
      if (name === 'default' && this.record.exports?.anonymousDefault) {
        // the function declaration is hoisted, so it exists before the module runs
        Object.defineProperty(getter(), 'name', { value: 'default', configurable: true })
      }
      const get = this.track(name, getter)
      if (this.getters) {
        this.getters.set(name, get)
      } else {
        this.define(name, get)
      }
    }
    if (!this.hasPlaceholders && this.record.knownNames) {
      Object.preventExtensions(this.exports)
    }
  }

  // the scope of the module exists, but its code did not run: the getters wait
  deferExports(): void {
    this.getters = new Map()
  }

  // in benchmark mode, every export getter counts its reads, a re-export reports
  // the module and the name that it reads. `from` is the index of an import or a namespace
  private track(
    name: string,
    getter: () => unknown,
    from?: number | object,
    imported: string | null = name,
  ): () => unknown {
    const tracker = this.host.getterTracker()
    if (!tracker) {
      return getter
    }
    let moduleId: string | undefined
    if (typeof from === 'number') {
      const target = this.record.targets[from]
      moduleId =
        target instanceof ModuleRecord
          ? target.id
          : isExternal(target)
            ? target.externalize
            : this.record.imports[from][0]
    } else if (from) {
      moduleId = owners.get(from)?.record.id
    }
    return tracker.track(
      this.record.id,
      name,
      getter,
      moduleId === undefined ? undefined : { moduleId, exportName: imported },
    )
  }

  /**
   * Like the link of ES modules, a re-export reads the binding of the import, without a getter
   * of this module in between. The import is the mock if a mock replaces the module.
   */
  linkReexports(index: number, namespace: any): void {
    const names = this.record.reexports?.get(index)
    if (!names || namespace instanceof Promise) {
      return
    }
    for (const [name, imported] of names) {
      this.define(
        name,
        this.track(
          name,
          imported === null ? () => this.host.toNamespace(namespace) : () => namespace[imported],
          index,
          imported,
        ),
      )
    }
  }

  /**
   * The line of `export *` ran. If the names are known, they link to the source when
   * they are read, otherwise the names of the source are copied.
   */
  linkStar(index: number, namespace: unknown): void {
    const source =
      typeof namespace === 'object' && namespace !== null ? owners.get(namespace) : undefined
    if (
      source &&
      (this.record.lazy || hasKnownNames(this.record)) &&
      source.record === this.record.targets[index] &&
      source.hasAllNames()
    ) {
      ;(this.starNamespaces ??= new Map()).set(index, source.exports)
    } else {
      this.exportAll(namespace)
    }
  }

  // the namespace has the names of the analysis: a lazy module before it runs, or a module
  // whose imports were not mocked, its namespace can only lose names
  // oxlint-disable-next-line no-unused-private-class-members
  private hasAllNames(): boolean {
    if (this.record.lazy && this.status === 'linked') {
      return true
    }
    return (
      hasKnownNames(this.record) &&
      Object.keys(this.exports).length === getNames(this.record).length
    )
  }

  // like `export *` of ES modules, a name that two sources give with different bindings is not exported
  private exportAll(source: any): void {
    const exports = this.exports
    if (
      exports === source ||
      isPrimitive(source) ||
      Array.isArray(source) ||
      source instanceof Promise
    ) {
      return
    }
    const record = this.record
    const owner = owners.get(source)?.record
    const known = hasKnownNames(record)
    // without known names, two sources give the same binding if they give the same value
    const ambiguous = known ? getAmbiguousNames(record) : (this.ambiguousNames ??= new Set())
    for (const key in source) {
      if (
        key === 'default' ||
        key === '__esModule' ||
        ambiguous.has(key) ||
        (owner && isCircularStar(record, owner, key))
      ) {
        continue
      }
      const getter = Reflect.getOwnPropertyDescriptor(exports, key)?.get
      if (key in exports && !(getter && placeholders.has(getter))) {
        const previous = this.starSources?.get(key)
        if (previous !== undefined && previous !== source && previous[key] !== source[key]) {
          ambiguous.add(key)
          Reflect.deleteProperty(exports, key)
        }
        continue
      }
      if (!known) {
        ;(this.starSources ??= new Map()).set(key, source)
      }
      this.isUnsorted ||= !getter
      try {
        this.define(
          key,
          this.track(key, () => source[key], source),
        )
      } catch {}
    }
  }

  finish(): void {
    this.status = 'evaluated'
    this.parent = undefined
    this.node.evaluated = true
    if (this.getters) {
      for (const [name, get] of this.getters) {
        this.define(name, get)
      }
      this.getters = undefined
      this.resume = undefined
    }
    if (this.hasPlaceholders) {
      this.removePlaceholders()
    }
    if (this.isUnsorted) {
      sortKeys(this.exports)
    }
    Object.preventExtensions(this.exports)
    this.host.lockNamespace(this)
  }

  fail(error: unknown): void {
    this.status = 'failed'
    this.error = error
    this.parent = undefined
    this.node.evaluated = true
    this.getters = undefined
    this.resume = undefined
    // like ES modules, every later read throws the error of the evaluation
    const get = () => {
      throw error
    }
    for (const name of Object.keys(this.exports)) {
      this.define(name, get)
    }
    Object.preventExtensions(this.exports)
    this.host.lockNamespace(this)
  }

  /**
   * `require` cannot load an external in the graph of the module. The module only requested
   * its imports, so an import that can wait requests the module again.
   */
  rewind(): void {
    this.parent = undefined
    this.cycleRoot = undefined
    this.walking = false
    this.walkPromise = undefined
    if (this.status !== 'evaluating') {
      this.walked = false
      this.walkVersion = undefined
      return
    }
    this.status = 'linked'
    this.started = false
    this.resume = undefined
    this.getters = undefined
    this.starNamespaces = undefined
    if (this.record.lazy) {
      // the getters of the call that stopped read a scope that never gets its values
      this.definePlaceholders()
    }
  }
}

// the module of the object that the module loader uses as the namespace
export function getOwner(exports: unknown): ModuleInstance | undefined {
  return typeof exports === 'object' && exports !== null ? owners.get(exports) : undefined
}

// each placeholder keeps only the scope of this call, a module can have thousands of names
function createPlaceholder(instance: ModuleInstance, name: string): () => unknown {
  return () => instance.readPlaceholder(name)
}

export function isAncestor(
  instance: ModuleInstance,
  importer: ModuleInstance | undefined,
): boolean {
  for (let current = importer; current; current = current.parent) {
    if (current === instance) {
      return true
    }
  }
  return false
}

// `export *` adds its names when it runs, but a module namespace lists its keys in sorted order
function sortKeys(exports: Record<string, any>): void {
  const keys = Object.keys(exports)
  if (keys.every((key, index) => index === 0 || keys[index - 1] < key)) {
    return
  }
  const descriptors = Object.getOwnPropertyDescriptors(exports)
  for (const key of keys) {
    Reflect.deleteProperty(exports, key)
  }
  for (const key of keys.sort()) {
    Object.defineProperty(exports, key, descriptors[key])
  }
}
