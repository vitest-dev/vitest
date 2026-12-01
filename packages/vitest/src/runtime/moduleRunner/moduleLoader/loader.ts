import type { ManualMockedModule, MockedModule } from '@vitest/mocker'
import type {
  LinkedDependency,
  LinkedExternal,
  LinkedMockedModule,
  LinkedMockPath,
  LinkedModuleError,
  LinkedModule,
  LinkedProvider,
} from '../../../types/linker'
import type { LoaderContext } from './evaluator'
import type { ModuleRecords } from './records'
import type {
  ModuleRecord,
  ModuleInstance,
  LoaderEvaluator,
  LoaderMocks,
  ModuleLoaderOptions,
} from './types'
import fs from 'node:fs'
import { AutomockedModule, RedirectedModule } from '@vitest/mocker'
import { cleanUrl, noop } from '@vitest/utils/helpers'
import { dirname, resolve } from 'pathe'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../../utils/modules'
import { splitSourceMap, withInlineSourceMap } from '../../../utils/moduleSourceMap'
import { normalizeModuleId } from '../bareModuleMocker'
import { isPrimitive } from '../moduleEvaluator'
import { toModuleNotFoundError } from '../utils'
import { toCommonJsNamespace } from './evaluator'
import { createLinkError, findImportLocation } from './linkError'
import {
  createModuleNamespace,
  isNativeModuleNamespace,
  patchModuleNamespaceCheck,
} from './namespace'
import { ModuleSelection } from './selection'
import {
  AsyncExternalError,
  isAsyncExternal,
  isAncestor,
  isMockedDependency,
  isRequireAsyncError,
  removeExtension,
  SyncRequestError,
  toFetchResult,
} from './utils'

const { readFileSync } = fs
const placeholders = new WeakSet<() => unknown>()
// the transform leaves spaces of the same length after the export definitions
const YIELD = 'yield;'
const YIELD_SLOT = ' '.repeat(YIELD.length)

// `static`: a module reads the import synchronously
// `walk`: the imports of a module run before it, a pending factory can be awaited
// `dynamic`: `import()`, `root`: an evaluated module for `runner.import()`
type RequestMode = 'static' | 'walk' | 'dynamic' | 'root'

/**
 * Loads the static import graph of a module in one request and evaluates it
 * synchronously. A module without side effects runs before its importer if the code
 * uses its exports. A read of another module without side effects runs it at the read.
 */
export class ModuleLoader {
  private shared: ModuleRecords
  private instances = new Map<string, ModuleInstance>()
  private resets = 0
  private externals = new Map<string, any>()
  // `require` throws for a file that Node loads for one of these
  private externalImports = new Set<Promise<unknown>>()
  private providerNamespaces = new WeakMap<LinkedExternal, Record<string, unknown>>()
  private commonJsNamespaces = new WeakMap<object, Record<string, unknown>>()
  // the instance of each namespace, `export *` links to it and benchmark mode reports its module
  private namespaceInstances = new WeakMap<object, ModuleInstance>()
  // the records that the modules of this loader can import
  private entered = new Set<ModuleRecord>()
  // a module that a mock replaces is in the static graph, the imports run in order before the module
  private mocked = new Set<ModuleRecord>()
  // the `__mocks__` files that redirect mocks load
  private redirects = new Map<string, LinkedDependency>()
  // modules that a static mock replaced, with the original once it is needed
  private replaced = new Map<string, { dependency: LinkedMockedModule; importer: string }>()
  private originals = new Map<string, LinkedDependency>()
  private loadingOriginals = new Map<string, Promise<LinkedDependency>>()
  private staticMockTargets = new Set<string>()
  // a factory that runs before a module reads it throws at the read
  private factoryErrors = new WeakMap<MockedModule, unknown>()

  private selection: ModuleSelection

  constructor(private options: ModuleLoaderOptions) {
    this.shared = options.records
    this.selection = new ModuleSelection(this.shared)
    patchModuleNamespaceCheck()
  }

  private isLazy(record: ModuleRecord): boolean {
    return record.lazy && !this.selection.selected.has(record)
  }

  private needsWalk(record: ModuleRecord, instance?: ModuleInstance): boolean {
    if (!record.walk && !this.selection.walked.has(record)) {
      return false
    }
    return !instance?.walked || this.isStale(instance)
  }

  // a module in the graph of this module was selected after its imports ran
  private isStale(instance: ModuleInstance): boolean {
    return (
      !instance.walking &&
      instance.walkVersion !== this.selection.version &&
      this.selection.walked.has(instance.record)
    )
  }

  // other code gets the namespace of the module, so it can read every export
  private selectRoot(dependency: LinkedDependency): void {
    const record = typeof dependency === 'string' ? this.shared.records.get(dependency) : undefined
    if (record) {
      this.selection.root(record)
    }
  }

  // the modules that run for the first time get the evaluator of the runner
  async import(url: string, evaluator: LoaderEvaluator = this.options.evaluator): Promise<any> {
    await this.resolveMocks()
    const root = await this.load(url, undefined)
    await this.prepareMocks()
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestDependency(undefined, url, root, 'root', evaluator)),
      undefined,
    )
  }

  private async load(
    url: string,
    importer: string | undefined,
    original = false,
  ): Promise<LinkedDependency> {
    const vitest = this.options.getVitestExternal?.(url)
    if (vitest) {
      return vitest
    }
    if (isBuiltin(url)) {
      return { externalize: url, type: 'builtin' }
    }
    if (isBrowserExternal(url)) {
      return { externalize: toBuiltin(url), type: 'builtin' }
    }
    // bare specifiers resolve differently for each importer
    const key = url[0] === '/' ? url : `${importer}\0${url}`
    let resolved = this.shared.links.get(key)
    if (resolved === undefined || (original && isMockedDependency(resolved))) {
      // like the module runner, a module that a factory or a `__mocks__` file replaces is not fetched
      const mock = original ? undefined : this.options.mocks?.findMock(normalizeModuleId(url), url)
      if (mock?.type === 'manual' || mock?.type === 'redirect') {
        const dependency: LinkedMockedModule = { mocked: mock.id, url }
        this.addReplaced(dependency, importer ?? url)
        return dependency
      }
      const resolvingModules = this.options.tracking?.resolvingModules()
      resolvingModules?.add(url)
      try {
        resolved = await this.shared.fetch(url, importer, key, original, this.options)
      } finally {
        resolvingModules?.delete(url)
      }
    }
    this.enter(resolved, importer ?? url)
    this.selectRoot(resolved)
    return resolved
  }

  // adds the records that the dependency imports, the modules of other loaders
  // and their mocks do not change how the modules of this loader run
  private enter(dependency: LinkedDependency, importer: string): void {
    const stack: ModuleRecord[] = []
    const add = (dependency: LinkedDependency, importer: string) => {
      if (isMockedDependency(dependency)) {
        const original = this.originals.get(dependency.mocked)
        if (original === undefined) {
          this.addReplaced(dependency, importer)
          return
        }
        dependency = original
      }
      const record =
        typeof dependency === 'string' ? this.shared.records.get(dependency) : undefined
      if (record && !this.entered.has(record)) {
        this.entered.add(record)
        stack.push(record)
      }
    }
    add(dependency, importer)
    if (!stack.length) {
      return
    }
    const added: ModuleRecord[] = []
    while (stack.length) {
      const record = stack.pop()!
      added.push(record)
      const name = record.module.file || record.module.id
      for (const next of record.dependencies.values()) {
        add(next, name)
      }
    }
    // a mock can replace a module that cannot load, so these modules check their graph later
    if (!added.some((record) => record.module.hoisted)) {
      try {
        this.checkLinks(added[0], new Set(added))
      } catch (error) {
        for (const record of added) {
          this.entered.delete(record)
        }
        throw error
      }
    }
    this.markStaticMockImporters(added)
    this.selection.enter(added)
  }

  // like the link step of ES modules, a module that cannot load and a missing
  // export fail before a module of the graph runs
  private checkLinks(root: ModuleRecord, include: Set<ModuleRecord> | undefined): void {
    const order: ModuleRecord[] = []
    // like ES modules, a module is linked after its imports
    const linkOrder: ModuleRecord[] = []
    const visited = new Set<ModuleRecord>()
    const visit = (record: ModuleRecord) => {
      if (visited.has(record) || (include && !include.has(record))) {
        return
      }
      visited.add(record)
      order.push(record)
      for (const dependency of record.dependencies.values()) {
        const next =
          typeof dependency === 'string' ? this.shared.records.get(dependency) : undefined
        if (next) {
          visit(next)
        }
      }
      linkOrder.push(record)
    }
    visit(root)
    for (const record of order) {
      for (const [specifier, dependency] of record.module.imports) {
        if (
          typeof dependency === 'object' &&
          'error' in dependency &&
          !this.findMock(dependency, specifier)
        ) {
          throw toModuleNotFoundError(
            dependency.error,
            specifier,
            record.module.file || record.module.id,
          )
        }
      }
    }
    for (const record of linkOrder) {
      const imports = record.module.imports
      for (let index = 0; index < imports.length; index++) {
        const [specifier, dependency, names] = imports[index]
        if (!names || typeof dependency !== 'string') {
          continue
        }
        const source = this.shared.records.get(dependency)
        if (!source || !this.shared.hasKnownNames(source) || this.findMock(dependency, specifier)) {
          continue
        }
        for (const name of names) {
          const problem = this.shared.findExportProblem(source, name)
          if (!problem) {
            continue
          }
          const conflict =
            problem === 'ambiguous' ? this.shared.findConflict(source, name) : undefined
          throw conflict
            ? this.createLinkError(
                conflict.record,
                findImport(conflict.record, conflict.specifier),
                conflict.specifier,
                conflict.name,
                problem,
                conflict.imported,
              )
            : this.createLinkError(record, index, specifier, name, problem)
        }
      }
    }
  }

  // `importIndex` is the index of the import in the module, `imported` is the name
  // in its line, `null` for `export *`
  private createLinkError(
    record: ModuleRecord,
    importIndex: number | undefined,
    specifier: string,
    name: string,
    problem: 'missing' | 'ambiguous',
    imported: string | null = name,
  ): SyntaxError {
    let location: string | undefined
    if (importIndex !== undefined) {
      try {
        location = findImportLocation(
          { ...this.getSource(record), file: cleanUrl(record.module.file || record.module.id) },
          importIndex,
          imported,
        )
      } catch {
        // the error without a code frame
      }
    }
    return createLinkError(specifier, name, problem, location)
  }

  // the modules that a static `vi.mock` of the graph replaces: their importers can wait for a factory
  private markStaticMockImporters(added: ModuleRecord[]): void {
    for (const record of added) {
      for (const [specifier, resolved] of Object.entries(record.module.mocks ?? {})) {
        this.staticMockTargets.add(normalizeModuleId(resolved?.id ?? specifier))
        this.staticMockTargets.add(resolved?.url ?? specifier)
      }
    }
    if (!this.staticMockTargets.size) {
      return
    }
    const queue: ModuleRecord[] = []
    const mark = (key: string) => {
      for (const record of this.shared.importersOf.get(key) ?? []) {
        if (this.entered.has(record) && !this.mocked.has(record)) {
          this.mocked.add(record)
          queue.push(record)
        }
      }
    }
    for (const key of this.staticMockTargets) {
      mark(key)
    }
    while (queue.length) {
      const record = queue.pop()!
      mark(record.module.id)
      mark(record.module.url)
    }
  }

  /**
   * The path of a static `vi.mock` or `vi.unmock` call, resolved by the server.
   * `undefined` if the server did not resolve it.
   */
  getResolvedMock(importer: string, rawId: string): LinkedMockPath | null | undefined {
    return this.shared.getResolvedMock(importer, rawId)
  }

  private getInstance(
    record: ModuleRecord,
    evaluator: LoaderEvaluator,
    scope: Map<string, ModuleInstance>,
  ): ModuleInstance {
    const id = record.module.id
    const current = scope.get(id)
    const isCurrentScope = scope === this.instances
    // `vi.resetModules` and the module invalidation remove the exports of the node
    if (current && (!isCurrentScope || current.node.exports === current.exports)) {
      return current
    }
    const node = this.options.evaluatedModules.ensureModule(id, record.module.url)
    const exports = createModuleNamespace()
    if (isCurrentScope) {
      node.exports = exports
      node.evaluated = false
      node.promise = undefined
    }
    const instance: ModuleInstance = {
      record,
      node,
      evaluator,
      exports,
      scope,
      status: 'linked',
      walked: false,
    }
    if (record.lazy) {
      this.definePlaceholders(instance)
      // like a module namespace, it has every name before the module runs
      Object.preventExtensions(exports)
    } else if (record.reexports) {
      // until the line of the import runs, a re-export reads the binding of the module that declares it
      for (const [specifier, names] of record.reexports) {
        for (const [name, imported] of names) {
          Object.defineProperty(exports, name, {
            enumerable: true,
            configurable: true,
            get: this.trackExport(
              instance,
              name,
              () => this.readImportBinding(instance, specifier, imported),
              specifier,
              imported,
            ),
          })
        }
      }
    }
    this.namespaceInstances.set(exports, instance)
    scope.set(id, instance)
    return instance
  }

  // like evaluated modules, the static imports of a module linked before
  // `vi.resetModules` get the instances of its graph
  private getScope(
    importer: ModuleInstance | undefined,
    mode: RequestMode,
  ): Map<string, ModuleInstance> {
    const resets = this.options.evaluatedModules.resets ?? 0
    if (resets !== this.resets) {
      this.resets = resets
      const instances = new Map<string, ModuleInstance>()
      // the modules that the reset keeps
      for (const [id, instance] of this.instances) {
        if (instance.node.exports === instance.exports) {
          instances.set(id, instance)
        }
      }
      this.instances = instances
    }
    return importer && (mode === 'static' || mode === 'walk') ? importer.scope : this.instances
  }

  // the evaluation replaces every placeholder with the getter of the binding
  private definePlaceholders(instance: ModuleInstance): void {
    const names = this.shared.getNames(instance.record)
    for (let index = 0; index < names.length; index++) {
      const name = names[index]
      const get = this.createPlaceholder(instance, name)
      placeholders.add(get)
      Object.defineProperty(instance.exports, name, { enumerable: true, configurable: true, get })
    }
  }

  // each placeholder keeps only the scope of this call, a module can have thousands of names
  private createPlaceholder(instance: ModuleInstance, name: string): () => unknown {
    return () => {
      if (instance.status === 'linked') {
        // a module in a cycle reads the binding before this module runs
        if (instance.walking) {
          return this.readBeforeRun(instance, name)
        }
        this.withoutRestart(() => this.evaluate(instance, undefined))
      } else if (instance.status === 'failed') {
        throw instance.error
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(instance.exports, name)
      if (!descriptor || (descriptor.get && placeholders.has(descriptor.get))) {
        // a module in a cycle reads the binding while this module runs
        return this.linkStarName(instance, name)
          ? Reflect.get(instance.exports, name)
          : this.readBeforeRun(instance, name)
      }
      return Reflect.get(instance.exports, name)
    }
  }

  // like ES modules, the scope of a module exists before it runs: a function declaration has its
  // value, a `let` binding throws, and a re-export reads the binding of the module that declares it
  private readBeforeRun(instance: ModuleInstance, name: string): unknown {
    const exports = instance.record.module.exports
    if (!exports) {
      return undefined
    }
    const origin =
      exports.from && Object.hasOwn(exports.from, name) ? exports.from[name] : undefined
    if (origin) {
      return this.readImportBinding(instance, origin[0], origin[1])
    }
    if (exports.names.includes(name)) {
      if (instance.status === 'linked' && !instance.resume) {
        this.instantiate(instance)
      }
      return instance.getters ? instance.getters.get(name)?.() : Reflect.get(instance.exports, name)
    }
    for (const specifier of exports.star) {
      const source = this.peekImport(instance, specifier)
      if (source && 'instance' in source) {
        const record = source.instance.record
        const exported = this.shared.hasKnownNames(record)
          ? this.shared.getNames(record).includes(name)
          : name in source.instance.exports
        if (exported) {
          return this.readBinding(source.instance, name)
        }
      } else if (source && name in source.namespace) {
        return source.namespace[name]
      }
    }
    return undefined
  }

  // like the link of ES modules, a re-export reads the binding in the module that declares it,
  // also before the line of the import runs. `null` reads the namespace
  private readImportBinding(
    instance: ModuleInstance,
    specifier: string,
    name: string | null,
  ): unknown {
    const source = this.peekImport(instance, specifier)
    if (!source) {
      return undefined
    }
    if ('instance' in source) {
      return name === null ? source.instance.exports : this.readBinding(source.instance, name)
    }
    return name === null ? source.namespace : source.namespace[name]
  }

  // like the binding of an ES module that did not run yet
  private readBinding(source: ModuleInstance, name: string): unknown {
    return source.status === 'linked'
      ? this.readBeforeRun(source, name)
      : Reflect.get(source.exports, name)
  }

  // the instance of an inlined import or the namespace of an external that is loaded, without running them
  private peekImport(
    instance: ModuleInstance,
    specifier: string,
  ): { instance: ModuleInstance } | { namespace: Record<string, any> } | undefined {
    const dependency = instance.record.dependencies.get(specifier)
    if (typeof dependency === 'string') {
      const record = this.shared.records.get(dependency)
      return record && { instance: this.getInstance(record, instance.evaluator, instance.scope) }
    }
    if (typeof dependency === 'object' && 'externalize' in dependency) {
      const namespace = this.externals.get(
        this.externalKey(dependency.externalize, dependency.type, instance),
      )
      return namespace && { namespace }
    }
  }

  // a generator creates the scope of the module and runs its export definitions,
  // the rest of the module runs when the module is evaluated
  private instantiate(instance: ModuleInstance): void {
    const offset = instance.record.module.exportsEnd
    const code = this.getCode(instance)
    if (offset === undefined || code.slice(offset, offset + YIELD.length) !== YIELD_SLOT) {
      return
    }
    // the placeholders of a lazy module stay until it runs
    if (instance.record.lazy) {
      instance.getters = new Map()
    }
    instance.resume = instance.evaluator.instantiateLinkedModule(
      this.createContext(instance),
      `${code.slice(0, offset)}${YIELD}${code.slice(offset + YIELD.length)}`,
      instance.node,
    )
  }

  // like the link of ES modules, a name of `export *` reads the source module, once the line
  // of its import ran
  private linkStarName(instance: ModuleInstance, name: string): boolean {
    const namespaces = instance.starNamespaces
    const exports = instance.record.module.exports
    if (!namespaces || !exports || exports.names.includes(name)) {
      return false
    }
    const specifier = this.shared.findStarSource(instance.record, name)
    const namespace = specifier === undefined ? undefined : namespaces.get(specifier)
    if (!namespace) {
      return false
    }
    Object.defineProperty(instance.exports, name, {
      enumerable: true,
      configurable: true,
      get: this.trackExport(instance, name, () => namespace[name], namespace),
    })
    return true
  }

  // the names that the module did not define, the names of linked `export *` stay
  private removePlaceholders(instance: ModuleInstance): void {
    const record = instance.record
    const exports = record.module.exports
    const namespaces = instance.starNamespaces
    const names =
      namespaces && exports && namespaces.size === exports.star.length
        ? exports.names
        : this.shared.getNames(record)
    for (let index = 0; index < names.length; index++) {
      const name = names[index]
      const getter = Reflect.getOwnPropertyDescriptor(instance.exports, name)?.get
      if (!getter || !placeholders.has(getter)) {
        continue
      }
      const specifier =
        namespaces && exports && !exports.names.includes(name)
          ? this.shared.findStarSource(record, name)
          : undefined
      if (specifier === undefined || !namespaces?.has(specifier)) {
        Reflect.deleteProperty(instance.exports, name)
      }
    }
  }

  private request(
    id: string,
    importer: ModuleInstance | undefined,
    mode: RequestMode,
    eager: boolean,
    evaluator: LoaderEvaluator | undefined,
  ): any {
    const record = this.shared.records.get(id)
    if (!record) {
      throw new Error(`[vitest] Module "${id}" is not in the graph of the module loader.`)
    }
    const canWait = mode !== 'static'
    const instance = this.getInstance(
      record,
      importer?.evaluator ?? evaluator ?? this.options.evaluator,
      this.getScope(importer, mode),
    )
    if (importer) {
      instance.node.importers.add(importer.node.id)
      importer.node.imports.add(instance.node.id)
    }
    this.options.tracking?.dependencies()?.add(instance.node.id)

    switch (instance.status) {
      case 'evaluated':
        return this.isStale(instance) ? this.walk(instance, importer, canWait) : instance.exports
      case 'failed':
        throw instance.error
      case 'evaluating':
        // like a cycle, a factory gets the partial exports of a module that waits for it
        return canWait &&
          instance.promise &&
          !isAncestor(instance, importer) &&
          !this.options.mocks?.isWaitingForFactory(instance.node)
          ? instance.promise
          : instance.exports
    }

    const run = eager || !this.isLazy(record)
    if (run && record.async) {
      if (canWait) {
        return this.evaluateAsync(instance, importer)
      }
      // a lazy module runs synchronously after the async modules of its walk
      if (!record.lazy || !instance.walked || instance.walkPromise) {
        throw new SyncRequestError(createTopLevelAwaitMessage(id))
      }
      return this.evaluate(instance, importer)
    }
    if (this.mocked.has(record)) {
      return this.prepare(instance, importer, run, canWait)
    }
    if (run) {
      return this.evaluate(instance, importer)
    }
    if (this.needsWalk(record, instance)) {
      return this.walk(instance, importer, canWait)
    }
    if (canWait && instance.walkPromise && !isAncestor(instance, importer)) {
      return instance.walkPromise
    }
    return instance.exports
  }

  // a lazy module does not run with its importer, but the selected modules and the modules with
  // side effects or top-level `await` in its graph run now, in the same order as without lazy modules
  private walk(
    instance: ModuleInstance,
    importer: ModuleInstance | undefined,
    canWait: boolean,
  ): any {
    instance.walked = true
    instance.walking = true
    instance.walkVersion = this.selection.version
    instance.parent = importer
    const imports = instance.record.module.imports.filter(([, dependency]) => {
      if (typeof dependency !== 'string') {
        return true
      }
      const record = this.shared.records.get(dependency)
      return !!record && (!this.isLazy(record) || this.needsWalk(record))
    })
    const done = () => {
      instance.walking = false
      instance.parent = undefined
      instance.walkPromise = undefined
    }
    let pending: Promise<unknown> | undefined
    try {
      if (canWait && instance.record.async) {
        pending = this.requestAll(instance, imports, 'walk')
      } else {
        for (const [specifier, dependency] of imports) {
          this.requestDependency(instance, specifier, dependency, 'static')
        }
      }
    } catch (error) {
      done()
      if (error instanceof AsyncExternalError) {
        this.rewind(instance)
      }
      throw error
    }
    if (!pending) {
      done()
      return instance.exports
    }
    const promise = pending.then(
      () => {
        done()
        return instance.exports
      },
      (error) => {
        done()
        throw error
      },
    )
    instance.walkPromise = promise
    return promise
  }

  // like ES modules, an import starts before the async imports before it finish,
  // but unlike ES modules, no other module runs until an external in `import()` finishes,
  // because `import()` does not tell when the external reaches its first `await`
  private requestAll(
    instance: ModuleInstance,
    imports: LinkedModule['imports'],
    mode: RequestMode,
    start = 0,
    pending: Promise<unknown>[] = [],
  ): Promise<unknown> | undefined {
    for (let index = start; index < imports.length; index++) {
      const waiting = this.waitForExternals()
      if (waiting) {
        return waiting.then(() => this.requestAll(instance, imports, mode, index, pending))
      }
      const [specifier, dependency] = imports[index]
      const value = this.requestDependency(instance, specifier, dependency, mode)
      if (value instanceof Promise) {
        pending.push(value)
      }
    }
    return pending.length ? Promise.all(pending) : undefined
  }

  private waitForExternals(): Promise<void> | undefined {
    if (!this.externalImports.size) {
      return undefined
    }
    return Promise.allSettled(this.externalImports).then(() => this.waitForExternals())
  }

  // another `import()` can start while this one waits, so the check runs again right before `fn`
  private afterExternals<T>(fn: () => T): T | Promise<T> {
    const waiting = this.waitForExternals()
    return waiting ? waiting.then(() => this.afterExternals(fn)) : fn()
  }

  // the imports run in source order before the module (or its walk), and the
  // next import waits for a factory that returns a promise
  private prepare(
    instance: ModuleInstance,
    parent: ModuleInstance | undefined,
    run: boolean,
    canWait: boolean,
  ): any {
    // like a cycle, a factory gets the partial exports of a module that waits for it
    if (!run && instance.walked) {
      return canWait &&
        instance.walkPromise &&
        !isAncestor(instance, parent) &&
        !this.options.mocks?.isWalkWaitingForFactory(instance.node.id)
        ? instance.walkPromise
        : instance.exports
    }
    instance.parent = parent
    if (run) {
      instance.status = 'evaluating'
    } else {
      instance.walked = true
      instance.walking = true
    }
    const include = run
      ? undefined
      : (specifier: string, dependency: LinkedDependency) => this.isWalked(specifier, dependency)
    const endWalk = () => {
      instance.walking = false
      instance.parent = undefined
      instance.walkPromise = undefined
    }
    const done = () => {
      if (!run) {
        endWalk()
        return instance.exports
      }
      const waiting = canWait ? this.runFactoriesOf(instance) : undefined
      return waiting ? waiting.then(() => this.run(instance)) : this.run(instance)
    }
    const fail = (error: unknown) => {
      if (error instanceof AsyncExternalError) {
        this.rewind(instance)
      } else if (run) {
        this.fail(instance, error)
      } else {
        endWalk()
      }
      throw error
    }
    let pending: Promise<void> | void
    try {
      pending = this.requestInOrder(instance, include, canWait ? 'walk' : 'static')
    } catch (error) {
      return fail(error)
    }
    if (!pending) {
      const result = done()
      if (result instanceof Promise) {
        instance.promise = result
        instance.node.promise = result
      }
      return result
    }
    const promise = pending.then(() => this.afterExternals(done), fail)
    if (run) {
      instance.promise = promise
      instance.node.promise = promise
    } else {
      instance.walkPromise = promise
    }
    return promise
  }

  private isWalked(specifier: string, dependency: LinkedDependency): boolean {
    if (typeof dependency !== 'string') {
      return true
    }
    const record = this.shared.records.get(dependency)
    return (
      !!record &&
      (!this.isLazy(record) ||
        this.needsWalk(record) ||
        this.mocked.has(record) ||
        !!this.findMock(dependency, specifier))
    )
  }

  private requestInOrder(
    instance: ModuleInstance,
    include: ((specifier: string, dependency: LinkedDependency) => boolean) | undefined,
    mode: RequestMode,
    start = 0,
  ): Promise<void> | void {
    const imports = instance.record.module.imports
    for (let index = start; index < imports.length; index++) {
      const [specifier, dependency] = imports[index]
      if (include && !include(specifier, dependency)) {
        continue
      }
      const waiting = mode === 'static' ? undefined : this.waitForExternals()
      if (waiting) {
        return waiting.then(() => this.requestInOrder(instance, include, mode, index))
      }
      const value = this.requestDependency(instance, specifier, dependency, mode)
      const next = () => this.requestInOrder(instance, include, mode, index + 1)
      if (value instanceof Promise) {
        return value.then(() => this.applyPendingMocks(mode)).then(next)
      }
      const registering = this.applyPendingMocks(mode)
      if (registering) {
        return registering.then(next)
      }
    }
  }

  // like the module runner, the modules that run after a `vi.mock` call use the mock
  private applyPendingMocks(mode: RequestMode): Promise<void> | undefined {
    if (mode === 'static') {
      return undefined
    }
    return this.resolveMocks()?.then(() => this.prepareMocks())
  }

  private evaluate(
    instance: ModuleInstance,
    parent: ModuleInstance | undefined,
  ): Record<string, any> {
    instance.status = 'evaluating'
    instance.parent = parent
    return this.run(instance)
  }

  private run(instance: ModuleInstance): Record<string, any> {
    try {
      if (instance.resume) {
        instance.resume()
      } else if (this.hasNoCode(instance)) {
        this.runDeclarations(instance)
      } else {
        instance.evaluator.runLinkedModule(
          this.createContext(instance),
          this.getCode(instance),
          instance.node,
        )
      }
    } catch (error) {
      if (error instanceof AsyncExternalError) {
        this.rewind(instance)
      } else {
        this.fail(instance, error)
      }
      throw error
    }
    this.finish(instance)
    return instance.exports
  }

  // `require` cannot load an external in the graph of the module. The module only requested
  // its imports, so an import that can wait requests the module again
  private rewind(instance: ModuleInstance): void {
    instance.parent = undefined
    instance.walking = false
    instance.walkPromise = undefined
    if (instance.status !== 'evaluating') {
      instance.walked = false
      instance.walkVersion = undefined
      return
    }
    instance.status = 'linked'
    instance.resume = undefined
    instance.getters = undefined
    instance.starNamespaces = undefined
    if (instance.record.lazy) {
      // the getters of the call that stopped read a scope that never gets its values
      this.definePlaceholders(instance)
    }
  }

  // the code that reads the module is on the stack, so its modules cannot be requested again
  private withoutRestart<T>(request: () => T): T {
    try {
      return request()
    } catch (error) {
      throw error instanceof AsyncExternalError ? new SyncRequestError(error.message) : error
    }
  }

  // like ES modules, the static imports of an async module start before
  // its own code, and only the async ones are awaited
  private evaluateAsync(
    instance: ModuleInstance,
    parent: ModuleInstance | undefined,
  ): Promise<any> {
    instance.status = 'evaluating'
    instance.parent = parent
    let evaluation: Promise<unknown>
    try {
      const pending = instance.record.module.hoisted
        ? undefined
        : this.mocked.has(instance.record)
          ? this.requestInOrder(instance, undefined, 'walk')
          : this.requestAll(instance, instance.record.module.imports, 'walk')
      const run = () =>
        this.afterExternals(() => {
          // a module with hoisted mocks reads each import when it waits for it
          const waiting = instance.record.module.hoisted ? undefined : this.runFactoriesOf(instance)
          return waiting
            ? waiting.then(() => this.runAsyncModule(instance))
            : this.runAsyncModule(instance)
        })
      evaluation = pending ? pending.then(run) : Promise.resolve(run())
    } catch (error) {
      evaluation = Promise.reject(error)
    }
    const promise = evaluation.then(
      () => {
        this.finish(instance)
        return instance.exports
      },
      (error) => {
        this.fail(instance, error)
        throw error
      },
    )
    instance.promise = promise
    instance.node.promise = promise
    return promise
  }

  private runAsyncModule(instance: ModuleInstance): Promise<void> | void {
    if (instance.resume) {
      return instance.resume()
    }
    if (this.hasNoCode(instance)) {
      return this.runDeclarations(instance)
    }
    return instance.evaluator.runLinkedModule(
      this.createContext(instance),
      this.getCode(instance),
      instance.node,
      instance.record.module.topLevelAwait,
    )
  }

  private getCode(instance: ModuleInstance): string {
    const source = this.getSource(instance.record)
    instance.node.meta ??= toFetchResult(instance.record.module, source)
    // a debugger reads the source map from the code
    return this.options.inlineSourceMap?.() ? withInlineSourceMap(source).code : source.code
  }

  // a module with only import and export-from declarations is not compiled,
  // with coverage it runs as code, so coverage reports it
  private hasNoCode(instance: ModuleInstance): boolean {
    return !!instance.record.module.reexportOnly && !this.options.compileReexports?.()
  }

  // what the code of a module with only import and export-from declarations does
  private runDeclarations(instance: ModuleInstance): void {
    const { imports, exports } = instance.record.module
    for (const [specifier, dependency] of imports) {
      if (exports?.star.includes(specifier)) {
        this.exportAllFrom(instance, specifier, dependency)
      } else {
        this.importStatic(instance, specifier, dependency)
      }
    }
  }

  // a lazy module that never runs is never read
  private getSource(record: ModuleRecord): { code: string; sourceMap: string | undefined } {
    if (!record.source) {
      const { code, sourceMap, tmp } = record.module
      if (code != null) {
        record.source = { code, sourceMap }
      } else if (tmp != null) {
        record.source = splitSourceMap(readFileSync(tmp, 'utf-8'))
      } else {
        throw new Error(`[vitest] The code of "${record.module.id}" was not sent to the worker.`)
      }
    }
    return record.source
  }

  private finish(instance: ModuleInstance): void {
    instance.walkVersion = this.selection.version
    instance.status = 'evaluated'
    instance.parent = undefined
    instance.node.evaluated = true
    if (instance.getters) {
      for (const [name, get] of instance.getters) {
        Object.defineProperty(instance.exports, name, { enumerable: true, configurable: true, get })
      }
      instance.getters = undefined
      instance.resume = undefined
    }
    if (instance.record.lazy) {
      this.removePlaceholders(instance)
    } else if (
      !instance.record.module.exports ||
      instance.record.module.exports.star.length ||
      instance.record.reexports
    ) {
      sortKeys(instance.exports)
    }
    Object.preventExtensions(instance.exports)
  }

  private fail(instance: ModuleInstance, error: unknown): void {
    instance.status = 'failed'
    instance.error = error
    instance.parent = undefined
    instance.node.evaluated = true
    instance.getters = undefined
    instance.resume = undefined
    // like ES modules, every later read throws the error of the evaluation
    const get = () => {
      throw error
    }
    for (const name of Object.keys(instance.exports)) {
      Object.defineProperty(instance.exports, name, { enumerable: true, configurable: true, get })
    }
    Object.preventExtensions(instance.exports)
  }

  private createContext(instance: ModuleInstance): LoaderContext {
    const module = instance.record.module
    const meta = this.options.createImportMeta(cleanUrl(module.file || module.id))
    if (meta instanceof Promise) {
      throw new TypeError(
        '[vitest] "createImportMeta" must be synchronous with "experimental.lazyImports".',
      )
    }
    const exports = instance.exports
    return {
      import: (index, wait) => {
        const [specifier, dependency] = module.imports[index]
        return this.importStatic(instance, specifier, dependency, wait)
      },
      dynamicImport: (specifier) => this.importDynamic(instance, specifier),
      exports,
      exportAll: (index, wait) => {
        const [specifier, dependency] = module.imports[index]
        return this.exportAllFrom(instance, specifier, dependency, wait)
      },
      defineExports: (...definitions) => {
        for (let index = 0; index < definitions.length; index += 2) {
          const name = definitions[index]
          const getter = definitions[index + 1]
          if (typeof name !== 'string' || typeof getter !== 'function') {
            continue
          }
          if (name === 'default' && module.exports?.anonymousDefault) {
            // the function declaration is hoisted, so it exists before the module runs
            Object.defineProperty(getter(), 'name', { value: 'default', configurable: true })
          }
          const get = this.trackExport(instance, name, getter)
          if (instance.getters) {
            instance.getters.set(name, get)
          } else {
            Object.defineProperty(exports, name, { enumerable: true, configurable: true, get })
          }
        }
      },
      meta,
    }
  }

  // in benchmark mode, every export getter counts its reads, a re-export reports
  // the module and the name that it reads
  private trackExport(
    instance: ModuleInstance,
    name: string,
    getter: () => unknown,
    from?: string | object,
    imported: string | null = name,
  ): () => unknown {
    const tracker = this.options.getterTracker?.()
    if (!tracker) {
      return getter
    }
    let moduleId: string | undefined
    if (typeof from === 'string') {
      const dependency = instance.record.dependencies.get(from)
      moduleId =
        typeof dependency === 'string'
          ? dependency
          : dependency && 'externalize' in dependency
            ? dependency.externalize
            : from
    } else if (from) {
      moduleId = this.namespaceInstances.get(from)?.record.module.id
    }
    return tracker.track(
      instance.record.module.id,
      name,
      getter,
      moduleId === undefined ? undefined : { moduleId, exportName: imported },
    )
  }

  // like rolldown, an importer outside of node mode gets `module.exports.default` as the
  // default export of an inlined CommonJS module with `__esModule`
  private interopCommonJs(
    dependency: LinkedDependency,
    importer: ModuleInstance | undefined,
    value: any,
  ): any {
    if (typeof dependency !== 'string' || importer?.record.module.nodeMode) {
      return value
    }
    if (this.shared.records.get(dependency)?.module.moduleType !== 'cjs') {
      return value
    }
    const interop = (exports: Record<string, any>) => {
      const moduleExports = exports.default
      if (isPrimitive(moduleExports) || !moduleExports.__esModule) {
        return exports
      }
      let namespace = this.commonJsNamespaces.get(exports)
      if (!namespace) {
        namespace = toCommonJsNamespace(moduleExports, false)
        this.commonJsNamespaces.set(exports, namespace)
      }
      return namespace
    }
    return value instanceof Promise ? value.then(interop) : interop(value)
  }

  // like the link of ES modules, a re-export reads the binding of the import, without a getter
  // of this module in between. The import is the mock if a mock replaces the module
  private linkReexports(instance: ModuleInstance, specifier: string, namespace: any): void {
    const names = instance.record.reexports?.get(specifier)
    if (!names || namespace instanceof Promise) {
      return
    }
    for (const [name, imported] of names) {
      Object.defineProperty(instance.exports, name, {
        enumerable: true,
        configurable: true,
        get: this.trackExport(
          instance,
          name,
          imported === null ? () => namespace : () => namespace[imported],
          specifier,
          imported,
        ),
      })
    }
  }

  // the names of a lazy module link to the source when they are read, see `linkStarName`,
  // otherwise the names of the source are copied after the line runs
  private exportAllFrom(
    instance: ModuleInstance,
    specifier: string,
    dependency: LinkedDependency,
    wait = false,
  ): unknown {
    const link = (namespace: unknown) => {
      const source =
        typeof namespace === 'object' && namespace !== null
          ? this.namespaceInstances.get(namespace)
          : undefined
      if (
        source &&
        instance.record.lazy &&
        source.record.module.id === dependency &&
        this.hasAllNames(source)
      ) {
        ;(instance.starNamespaces ??= new Map()).set(specifier, source.exports)
      } else {
        this.exportAll(instance, namespace)
      }
    }
    const value = this.importStatic(instance, specifier, dependency, wait)
    if (value instanceof Promise) {
      return value.then(link)
    }
    link(value)
  }

  // the namespace has the names of the analysis: a lazy module before it runs, or a module
  // whose imports were not mocked, its namespace can only lose names
  private hasAllNames(instance: ModuleInstance): boolean {
    if (instance.record.lazy && instance.status === 'linked') {
      return true
    }
    return (
      this.shared.hasKnownNames(instance.record) &&
      Object.keys(instance.exports).length === this.shared.getNames(instance.record).length
    )
  }

  // like `export *` of ES modules, a name that two sources give with different bindings is not exported
  private exportAll(instance: ModuleInstance, source: any): void {
    const exports = instance.exports
    if (
      exports === source ||
      isPrimitive(source) ||
      Array.isArray(source) ||
      source instanceof Promise
    ) {
      return
    }
    const record = instance.record
    const known = this.shared.hasKnownNames(record)
    // without known names, two sources give the same binding if they give the same value
    const ambiguous = known
      ? this.shared.getAmbiguousNames(record)
      : (instance.ambiguousNames ??= new Set())
    for (const key in source) {
      if (key === 'default' || key === '__esModule' || ambiguous.has(key)) {
        continue
      }
      const getter = Reflect.getOwnPropertyDescriptor(exports, key)?.get
      if (key in exports && !(getter && placeholders.has(getter))) {
        const previous = instance.starSources?.get(key)
        if (previous !== undefined && previous !== source && previous[key] !== source[key]) {
          ambiguous.add(key)
          Reflect.deleteProperty(exports, key)
        }
        continue
      }
      if (!known) {
        ;(instance.starSources ??= new Map()).set(key, source)
      }
      try {
        Object.defineProperty(exports, key, {
          enumerable: true,
          configurable: true,
          get: this.trackExport(instance, key, () => source[key], source),
        })
      } catch {}
    }
  }

  // an import after `vi.mock` can wait, the module awaits it
  private importStatic(
    instance: ModuleInstance,
    specifier: string,
    dependency: LinkedDependency,
    wait = false,
  ): any {
    if (!wait) {
      const value = this.requestDependency(instance, specifier, dependency, 'static')
      this.linkReexports(instance, specifier, value)
      return value
    }
    // like a dynamic import, a `vi.doMock` call before it applies
    const request = () => {
      if (!instance.linkChecked) {
        instance.linkChecked = true
        this.checkLinks(instance.record, undefined)
      }
      return this.afterExternals(() =>
        this.requestDependency(instance, specifier, dependency, 'walk'),
      )
    }
    const registering = this.applyPendingMocks('walk')
    const requested = registering ? registering.then(request) : request()
    const value = instance.record.reexports?.has(specifier)
      ? Promise.resolve(requested).then((namespace) => {
          this.linkReexports(instance, specifier, namespace)
          return namespace
        })
      : requested
    const imports = instance.record.module.imports
    // the code of the module that a step imports runs after its last import
    if (instance.parent || imports[imports.length - 1]?.[0] !== specifier) {
      return value
    }
    return Promise.resolve(value).then((exports) => {
      const waiting = this.runFactoriesOf(instance)
      return waiting ? waiting.then(() => exports) : exports
    })
  }

  private async importDynamic(instance: ModuleInstance, rawSpecifier: unknown): Promise<any> {
    await this.resolveMocks()
    const specifier = String(rawSpecifier)
    const module = instance.record.module
    let dependency = instance.record.dependencies.get(specifier)
    if (dependency === undefined) {
      const url = specifier[0] === '.' ? resolve(dirname(module.url), specifier) : specifier
      dependency = await this.load(url, module.file || module.id)
      ;(instance.record.dynamicImports ??= new Map()).set(specifier, dependency)
    }
    await this.prepareMocks()
    const loaded = dependency
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestDependency(instance, specifier, loaded, 'dynamic')),
      instance,
    )
  }

  private requestDependency(
    importer: ModuleInstance | undefined,
    specifier: string,
    dependency: LinkedDependency,
    mode: RequestMode,
    evaluator?: LoaderEvaluator,
  ): any {
    const mock = this.findMock(dependency, specifier)
    if (mock && !this.usesOriginal(mock, this.getScope(importer, mode))) {
      return this.requestMock(mock, dependency, importer, mode)
    }
    const value = this.interopCommonJs(
      dependency,
      importer,
      this.requestOriginal(importer, dependency, mode, mode === 'root', evaluator),
    )
    if (
      !importer ||
      (mode !== 'static' && mode !== 'walk') ||
      typeof dependency !== 'object' ||
      !('externalize' in dependency) ||
      dependency.type !== 'module'
    ) {
      return value
    }
    // like Vite, an ES module that Node loads is checked when it loads
    const check = (namespace: any) => {
      if (!isNativeModuleNamespace(namespace)) {
        return namespace
      }
      const index = findImport(importer.record, specifier)
      for (const name of (index === undefined
        ? undefined
        : importer.record.module.imports[index][2]) ?? []) {
        if (!(name in namespace)) {
          throw this.createLinkError(importer.record, index, specifier, name, 'missing')
        }
      }
      return namespace
    }
    return value instanceof Promise ? value.then(check) : check(value)
  }

  private requestOriginal(
    importer: ModuleInstance | undefined,
    dependency: LinkedDependency,
    mode: RequestMode,
    eager = mode === 'root',
    evaluator?: LoaderEvaluator,
  ): any {
    try {
      return this.loadOriginalModule(importer, dependency, mode, eager, evaluator)
    } catch (error) {
      if (mode === 'static' || !(error instanceof AsyncExternalError)) {
        throw error
      }
      // this import can wait, and the modules between it and the external did not run their
      // own code: they are requested again and wait for `import()` at the import of the external
      return this.requestOriginal(importer, dependency, mode, eager, evaluator)
    }
  }

  private loadOriginalModule(
    importer: ModuleInstance | undefined,
    dependency: LinkedDependency,
    mode: RequestMode,
    eager: boolean,
    evaluator: LoaderEvaluator | undefined,
  ): any {
    if (typeof dependency === 'string') {
      return this.request(dependency, importer, mode, eager, evaluator)
    }
    if ('mocked' in dependency) {
      const original = this.originals.get(dependency.mocked)
      if (original !== undefined) {
        return this.requestOriginal(importer, original, mode, eager, evaluator)
      }
      if (mode === 'static') {
        throw this.createReplacedError(dependency.url, importer)
      }
      const replaced = this.replaced.get(dependency.mocked)
      return this.loadOriginal(dependency, replaced?.importer)
        .then(() => this.loadOriginals())
        .then(() => this.requestOriginal(importer, dependency, mode, eager, evaluator))
    }
    if (mode === 'dynamic' || mode === 'root') {
      return this.importExternal(dependency, importer)
    }
    if (mode === 'walk' && 'externalize' in dependency) {
      const pending = this.importAsyncExternal(dependency, importer)
      if (pending) {
        return pending
      }
    }
    return this.loadDependency(dependency, importer)
  }

  // `require` cannot load these externals, so the async importer waits for `import()`
  private importAsyncExternal(
    dependency: LinkedExternal,
    importer: ModuleInstance | undefined,
  ): Promise<any> | undefined {
    const externals = dependency.providers ? this.getUsedProviders(dependency) : [dependency]
    const pending = externals
      .filter(
        (external) =>
          isAsyncExternal(external, (id) => this.shared.canRequire(id, this.options.evaluator)) &&
          !this.externals.has(
            this.externalKey(
              external.externalize,
              'type' in external ? external.type : 'module',
              importer,
            ),
          ),
      )
      .map((external) =>
        this.importExternal(
          {
            externalize: external.externalize,
            type: 'type' in external ? external.type : 'module',
          },
          importer,
        ),
      )
    if (!pending.length) {
      return undefined
    }
    return Promise.all(pending).then(() => this.loadDependency(dependency, importer))
  }

  private resolveMocks(): Promise<void> | undefined {
    return this.options.mocks?.resolvePendingMocks()
  }

  // only a runner with a mocker finds mocks
  private get mocks(): LoaderMocks {
    if (!this.options.mocks) {
      throw new Error('[vitest] This module runner does not support mocks.')
    }
    return this.options.mocks
  }

  private findMock(dependency: LinkedDependency, specifier: string): MockedModule | undefined {
    const mocks = this.options.mocks
    if (!mocks?.hasRegisteredMocks()) {
      return undefined
    }
    return mocks.findMock(...this.shared.getMockKeys(dependency, specifier))
  }

  // a factory imports the module that it mocks, or the original
  // module (or its `__mocks__` file) imports itself in a cycle
  private usesOriginal(mock: MockedModule, scope: Map<string, ModuleInstance>): boolean {
    if (mock.type === 'automock' || mock.type === 'autospy') {
      return false
    }
    const mocker = this.mocks
    if (mocker.isResolvingMock(mocker.getMockPath(mock.id))) {
      return true
    }
    if (scope.get(mock.id)?.status === 'evaluating') {
      return true
    }
    if (mock.type === 'redirect') {
      const redirect = this.redirects.get(mock.redirect)
      return typeof redirect === 'string' && scope.get(redirect)?.status === 'evaluating'
    }
    return false
  }

  private requestMock(
    mock: MockedModule,
    dependency: LinkedDependency,
    importer: ModuleInstance | undefined,
    mode: RequestMode,
  ): any {
    if (mock.type === 'manual') {
      if (this.factoryErrors.has(mock)) {
        throw this.factoryErrors.get(mock)
      }
      const mocker = this.mocks
      const exports = mocker.resolveFactory(mock)
      if (exports instanceof Promise) {
        if (mode === 'static') {
          exports.catch(() => {})
          throw this.createAsyncFactoryError(mock, importer)
        }
        for (let current = importer; current; current = current.parent) {
          mocker.addFactoryWaiter(mock, current.node.id)
        }
      }
      return exports
    }
    if (mock.type === 'redirect') {
      const redirect = this.redirects.get(mock.redirect)
      if (redirect !== undefined) {
        return this.requestOriginal(importer, redirect, mode)
      }
      if (mode === 'static') {
        throw this.createReplacedError(mock.redirect, importer)
      }
      return this.loadRedirect(mock.redirect).then((loaded) =>
        this.loadOriginals().then(() => this.requestOriginal(importer, loaded, mode)),
      )
    }
    return this.requestAutomock(mock, dependency, importer, mode)
  }

  // the original module runs when the test reads an export of the mock,
  // unless its imports wait for a factory
  private requestAutomock(
    mock: MockedModule,
    dependency: LinkedDependency,
    importer: ModuleInstance | undefined,
    mode: RequestMode,
  ): any {
    const mocker = this.mocks
    const node = this.options.evaluatedModules.ensureModule(
      mocker.getMockPath(mock.id),
      mocker.getMockPath(mock.url),
    )
    if (node.exports) {
      return node.exports
    }
    const type = mock.type === 'autospy' ? 'autospy' : 'automock'
    const exports = createModuleNamespace()
    node.exports = exports
    const fill = (original: Record<string, any>) => {
      for (const name of Object.keys(exports)) {
        Reflect.deleteProperty(exports, name)
      }
      mocker.mockObject(original, exports, type)
      return exports
    }
    const original =
      typeof dependency === 'string' ? this.shared.records.get(dependency) : undefined
    if (
      original &&
      this.isLazy(original) &&
      !original.async &&
      !this.mocked.has(original) &&
      this.shared.hasKnownNames(original)
    ) {
      let filled = false
      for (const name of this.shared.getNames(original)) {
        Object.defineProperty(exports, name, {
          enumerable: true,
          configurable: true,
          get: () => {
            if (!filled) {
              const value = this.withoutRestart(() =>
                this.requestOriginal(importer, dependency, 'static', true),
              )
              filled = true
              fill(value)
            }
            return Reflect.get(exports, name)
          },
        })
      }
      return exports
    }
    const reset = (error: unknown): never => {
      node.exports = undefined
      throw error
    }
    try {
      const value = this.requestOriginal(importer, dependency, mode, true)
      return value instanceof Promise ? value.then(fill, reset) : fill(value)
    } catch (error) {
      return reset(error)
    }
  }

  // before the graph runs: load the `__mocks__` files and the originals of the
  // replaced modules, and mark the modules that wait for a factory
  private async prepareMocks(): Promise<void> {
    const mocker = this.options.mocks
    const mocks = mocker?.hasRegisteredMocks() ? mocker.getRegisteredMocks() : []
    await Promise.all(
      mocks.flatMap((mock) =>
        mock.type === 'redirect' && !this.redirects.has(mock.redirect)
          ? [this.loadRedirect(mock.redirect)]
          : [],
      ),
    )
    await this.loadOriginals()
    if (!mocker || !mocks.length) {
      return
    }
    const factories = mocks.filter((mock) => mock.type === 'manual' && !mocker.getMockExports(mock))
    if (!factories.length) {
      return
    }
    // the importers of a mocked module get its `__mocks__` file
    const redirected = new Map<string, MockedModule[]>()
    for (const mock of mocks) {
      const target = mock.type === 'redirect' ? this.redirects.get(mock.redirect) : undefined
      if (typeof target === 'string') {
        redirected.set(target, [...(redirected.get(target) ?? []), mock])
      }
    }
    const marked = new Set<ModuleRecord>()
    const queue: ModuleRecord[] = []
    const markImporters = (id: string, url: string) => {
      for (const key of [id, url]) {
        for (const record of this.shared.importersOf.get(key) ?? []) {
          if (this.entered.has(record) && !marked.has(record)) {
            marked.add(record)
            queue.push(record)
          }
        }
      }
    }
    for (const mock of factories) {
      markImporters(mock.id, mock.url)
    }
    while (queue.length) {
      const record = queue.pop()!
      this.mocked.add(record)
      markImporters(record.module.id, record.module.url)
      for (const mock of redirected.get(record.module.id) ?? []) {
        markImporters(mock.id, mock.url)
      }
    }
  }

  private async afterPendingFactories(
    value: any,
    waiter: ModuleInstance | undefined,
  ): Promise<any> {
    const exports = value instanceof Promise ? await value : value
    await this.runPendingFactories(waiter)
    return exports
  }

  // a module that did not run yet reads its imports synchronously when it runs
  private runPendingFactories(waiter: ModuleInstance | undefined): Promise<void> | undefined {
    const mocker = this.options.mocks
    if (!mocker?.hasRegisteredMocks() || mocker.isInFactory()) {
      return undefined
    }
    return this.runFactories(this.getPendingFactories(), waiter)
  }

  // a module reads its imports when its code runs, and the code of the
  // module that a step imports can run modules that did not run yet
  private runFactoriesOf(instance: ModuleInstance): Promise<void> | undefined {
    const mocker = this.options.mocks
    if (!mocker?.hasRegisteredMocks()) {
      return undefined
    }
    const factories = new Set<ManualMockedModule>()
    for (const [specifier, dependency] of instance.record.module.imports) {
      const mock = this.findMock(dependency, specifier)
      if (mock?.type === 'manual') {
        factories.add(mock)
      }
    }
    if (!instance.parent && !mocker.isInFactory()) {
      for (const mock of this.getPendingFactories()) {
        factories.add(mock)
      }
    }
    return this.runFactories(factories, instance)
  }

  private getPendingFactories(): ManualMockedModule[] {
    const mocker = this.mocks
    return mocker
      .getRegisteredMocks()
      .filter(
        (mock): mock is ManualMockedModule =>
          mock.type === 'manual' && !mocker.getMockExports(mock) && this.hasImporterToRun(mock),
      )
  }

  private hasImporterToRun(mock: MockedModule): boolean {
    for (const key of [mock.id, mock.url]) {
      for (const record of this.shared.importersOf.get(key) ?? []) {
        if (!this.entered.has(record)) {
          continue
        }
        const instance = this.instances.get(record.module.id)
        if (
          !instance ||
          instance.node.exports !== instance.exports ||
          instance.status === 'linked' ||
          instance.status === 'evaluating'
        ) {
          return true
        }
      }
    }
    return false
  }

  private runFactories(
    factories: Iterable<ManualMockedModule>,
    waiter: ModuleInstance | undefined,
  ): Promise<void> | undefined {
    const mocker = this.mocks
    const pending: Promise<void>[] = []
    const scope = this.getScope(waiter, 'static')
    for (const mock of factories) {
      if (
        mocker.getMockExports(mock) ||
        this.factoryErrors.has(mock) ||
        this.usesOriginal(mock, scope)
      ) {
        continue
      }
      let exports: unknown
      try {
        exports = mocker.resolveFactory(mock)
      } catch (error) {
        this.factoryErrors.set(mock, error)
        continue
      }
      if (exports instanceof Promise) {
        for (let current = waiter; current; current = current.parent) {
          mocker.addFactoryWaiter(mock, current.node.id)
        }
        pending.push(
          exports.then(noop, (error) => {
            this.factoryErrors.set(mock, error)
          }),
        )
      }
    }
    return pending.length ? Promise.all(pending).then(noop) : undefined
  }

  private loadRedirect(redirect: string): Promise<LinkedDependency> {
    return this.load(redirect, undefined).then(
      (loaded) => {
        this.redirects.set(redirect, loaded)
        return loaded
      },
      (error) => {
        const loaded = { error }
        this.redirects.set(redirect, loaded)
        return loaded
      },
    )
  }

  private addReplaced(dependency: LinkedMockedModule, importer: string): void {
    if (!this.originals.has(dependency.mocked) && !this.loadingOriginals.has(dependency.mocked)) {
      this.replaced.set(dependency.mocked, { dependency, importer })
    }
  }

  // a replaced module is loaded when no factory or `__mocks__` file replaces it anymore,
  // and the graph of the original can import modules that the mocks of other files replaced
  private async loadOriginals(): Promise<void> {
    for (;;) {
      const pending = Array.from(this.loadingOriginals.values())
      for (const { dependency, importer } of this.replaced.values()) {
        // a static `vi.mock` of the graph registers it when its module runs,
        // the walk loads the original if a `vi.unmock` removes the mock
        if (
          this.staticMockTargets.has(dependency.mocked) ||
          this.staticMockTargets.has(dependency.url)
        ) {
          continue
        }
        const mock = this.findMock(dependency, dependency.url)
        if (mock?.type !== 'manual' && mock?.type !== 'redirect') {
          pending.push(this.loadOriginal(dependency, importer))
        }
      }
      if (!pending.length) {
        return
      }
      await Promise.all(pending)
    }
  }

  private loadOriginal(
    dependency: LinkedMockedModule,
    importer: string | undefined,
  ): Promise<LinkedDependency> {
    const linking = this.loadingOriginals.get(dependency.mocked)
    if (linking) {
      return linking
    }
    this.replaced.delete(dependency.mocked)
    const save = (original: LinkedDependency) => {
      this.loadingOriginals.delete(dependency.mocked)
      this.originals.set(dependency.mocked, original)
      return original
    }
    const promise = this.load(dependency.url, importer, true).then(save, (error) => save({ error }))
    this.loadingOriginals.set(dependency.mocked, promise)
    return promise
  }

  async importActual(rawId: string, importer: string): Promise<any> {
    const dependency = await this.loadMocked(rawId, importer)
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestOriginal(undefined, dependency, 'dynamic')),
      undefined,
    )
  }

  async importMock(rawId: string, importer: string): Promise<any> {
    const dependency = await this.loadMocked(rawId, importer)
    return this.afterPendingFactories(
      this.afterExternals(() => this.loadMock(rawId, dependency, 'dynamic')),
      undefined,
    )
  }

  requireActual(rawId: string, importer: string): any {
    const dependency =
      this.enterRequired(importer, rawId, 'requireActual') ??
      this.resolveInGraph(rawId, importer, 'vi.requireActual', 'vi.importActual')
    return this.withoutRestart(() => this.requestOriginal(undefined, dependency, 'static'))
  }

  requireMock(rawId: string, importer: string): any {
    const dependency =
      this.enterRequired(importer, rawId, 'requireMock') ??
      this.resolveInGraph(rawId, importer, 'vi.requireMock', 'vi.importMock')
    return this.withoutRestart(() => this.loadMock(rawId, dependency, 'static'))
  }

  // the server adds the module of a static path to the graph of the file, it is linked when the call needs it
  private enterRequired(
    importer: string,
    rawId: string,
    method: 'requireActual' | 'requireMock',
  ): LinkedDependency | undefined {
    const dependency = this.shared.getRequired(importer, rawId, method)
    if (dependency !== undefined) {
      this.enter(dependency, importer)
      this.selectRoot(dependency)
    }
    return dependency
  }

  private async loadMocked(rawId: string, importer: string): Promise<LinkedDependency> {
    await this.resolveMocks()
    // a factory usually loads the path of its own `vi.mock` call
    const resolved = this.getResolvedMock(importer, rawId)
    const url =
      resolved === undefined
        ? (await this.mocks.resolveId(rawId, importer)).url
        : (resolved?.url ?? rawId)
    const dependency = await this.load(url, importer, true)
    await this.prepareMocks()
    return dependency
  }

  // like `vi.importMock`, a module without a registered mock gets its `__mocks__` file or a new automock
  private loadMock(rawId: string, dependency: LinkedDependency, mode: RequestMode): any {
    const mocker = this.mocks
    let mock = this.findMock(dependency, rawId)
    if (!mock) {
      const record =
        typeof dependency === 'string' ? this.shared.records.get(dependency) : undefined
      const id = normalizeModuleId(
        record
          ? record.module.id
          : typeof dependency === 'object' && 'externalize' in dependency
            ? dependency.externalize
            : rawId,
      )
      const external =
        record && !mocker.isExternalPath(record.module.file || record.module.id) ? null : rawId
      const redirect = mocker.findMockRedirect(id, external, rawId)
      mock = redirect
        ? new RedirectedModule(rawId, id, rawId, redirect)
        : new AutomockedModule(rawId, id, rawId)
    }
    if (mock.type !== 'automock' && mock.type !== 'autospy') {
      return this.requestMock(mock, dependency, undefined, mode)
    }
    const type = mock.type
    const create = (original: Record<string, any>) => mocker.mockObject(original, type)
    const original = this.requestOriginal(undefined, dependency, mode, true)
    return original instanceof Promise ? original.then(create) : create(original)
  }

  // a path that is not static is found without the server, so the module must be in the graph already
  private resolveInGraph(
    rawId: string,
    importer: string,
    api: string,
    asyncApi: string,
  ): LinkedDependency {
    const vitest = this.options.getVitestExternal?.(rawId)
    if (vitest) {
      return vitest
    }
    if (isBuiltin(rawId)) {
      return { externalize: rawId, type: 'builtin' }
    }
    const resolved =
      this.options.getResolvedId?.(rawId, importer) ?? this.getResolvedMock(importer, rawId)
    if (resolved) {
      const id = normalizeModuleId(resolved.id)
      const loaded =
        this.loadedHere(resolved.id) ??
        this.loadedHere(this.shared.links.get(resolved.url)) ??
        this.originals.get(resolved.id) ??
        this.replaced.get(resolved.id)?.dependency ??
        (this.externals.has(id) || this.externals.has(`${id}\0node`)
          ? { externalize: id, type: 'module' as const }
          : undefined)
      if (loaded !== undefined) {
        return loaded
      }
    }
    const record = this.shared.files.get(importer)
    const loaded = record && this.findImport(record, rawId)
    if (loaded !== undefined) {
      return loaded
    }
    throw new SyncRequestError(
      `[vitest] "${rawId}" is not in the module graph of the test file, so "${api}" in "${importer}" ` +
        `cannot return it. Use "${asyncApi}" instead.`,
    )
  }

  private findImport(record: ModuleRecord, rawId: string): LinkedDependency | undefined {
    const importer = record.module.file || record.module.id
    if (rawId[0] !== '.' && rawId[0] !== '/') {
      return (
        record.dependencies.get(rawId) ??
        this.loadedHere(this.shared.links.get(`${importer}\0${rawId}`))
      )
    }
    const url = rawId[0] === '.' ? resolve(dirname(record.module.url), rawId) : rawId
    const loaded = this.loadedHere(this.shared.links.get(url))
    if (loaded !== undefined) {
      return loaded
    }
    for (const imports of [record.dependencies, record.dynamicImports]) {
      for (const [specifier, dependency] of imports ?? []) {
        const path = cleanUrl(specifier)
        const base = path[0] === '.' ? resolve(dirname(record.module.url), path) : path
        if (
          base === url ||
          removeExtension(base) === url ||
          removeExtension(base) === `${url}/index`
        ) {
          const found = this.loadedHere(dependency)
          if (found !== undefined) {
            return found
          }
        }
      }
    }
  }

  // the modules that only other loaders loaded are not loaded here
  private loadedHere(dependency: LinkedDependency | undefined): LinkedDependency | undefined {
    if (typeof dependency !== 'string') {
      return dependency
    }
    const record = this.shared.records.get(dependency)
    return record && this.entered.has(record) ? dependency : undefined
  }

  private createAsyncFactoryError(mock: MockedModule, importer: ModuleInstance | undefined): Error {
    const module = importer ? importer.record.module.file || importer.record.module.id : undefined
    return new Error(
      `[vitest] The factory of "${mock.raw}" returns a promise that did not resolve before ` +
        `${module ? `"${module}"` : 'the module'} read it. Import the module again after the mock is added, ` +
        `or return the exports from the factory without a promise.`,
    )
  }

  private createReplacedError(url: string, importer: ModuleInstance | undefined): Error {
    const module = importer ? importer.record.module.file || importer.record.module.id : undefined
    return new SyncRequestError(
      `[vitest] "${url}" is not in the module graph of the test file, because a mock replaced it when ` +
        `${module ? `"${module}"` : 'the module'} was imported. Import the module again after the mock changes.`,
    )
  }

  private loadDependency(
    dependency: LinkedExternal | LinkedModuleError,
    importer: ModuleInstance | undefined,
  ): any {
    if ('error' in dependency) {
      throw this.toImportError(dependency, importer)
    }
    if (dependency.providers) {
      return this.getProviderNamespace(dependency, dependency.providers)
    }
    return this.requireExternal(dependency.externalize, dependency.type, importer)
  }

  private requireExternal(
    externalize: string,
    type: LinkedExternal['type'],
    importer: ModuleInstance | undefined,
  ): any {
    const key = this.externalKey(externalize, type, importer)
    const cached = this.externals.get(key)
    if (cached !== undefined) {
      return cached
    }
    const vitest = this.options.getVitestExternal?.(externalize)
    let namespace: any
    try {
      namespace = this.options.evaluator.requireExternalModule(
        vitest?.externalize ?? externalize,
        !!importer?.record.module.nodeMode,
      )
    } catch (error) {
      // `require` checks the graph of an ES module before a module of the graph runs
      if (type === 'module' && isRequireAsyncError(error)) {
        const message = createTopLevelAwaitMessage(externalize)
        // the importers of a known external wait for `import()`, so only a new one starts requests again
        throw this.shared.markAsyncExternal(externalize)
          ? new AsyncExternalError(message)
          : new SyncRequestError(message)
      }
      throw error
    }
    this.externals.set(key, namespace)
    return namespace
  }

  // the namespace of a CommonJS external depends on the mode of the importer, see `nodeMode`
  private externalKey(
    externalize: string,
    type: LinkedExternal['type'],
    importer: ModuleInstance | undefined,
  ): string {
    return type === 'commonjs' && importer?.record.module.nodeMode
      ? `${externalize}\0node`
      : externalize
  }

  // a package without side effects runs only the files of the names that the code reads:
  // the files of the selected names run with the importer, a read runs the file of another name
  private getProviderNamespace(
    dependency: LinkedExternal,
    providers: Record<string, LinkedProvider>,
  ): Record<string, unknown> {
    let namespace = this.providerNamespaces.get(dependency)
    if (!namespace) {
      namespace = createModuleNamespace()
      for (const name of Object.keys(providers).sort()) {
        const provider = providers[name]
        Object.defineProperty(namespace, name, {
          enumerable: true,
          configurable: true,
          get: () => {
            const exports = this.withoutRestart(() =>
              this.requireExternal(provider.externalize, 'module', undefined),
            )
            return provider.name === '*' ? exports : exports[provider.name]
          },
        })
      }
      Object.preventExtensions(namespace)
      this.providerNamespaces.set(dependency, namespace)
    }
    for (const provider of this.getUsedProviders(dependency)) {
      this.requireExternal(provider.externalize, 'module', undefined)
    }
    return namespace
  }

  // in the order of the names in the import declaration
  private getUsedProviders(dependency: LinkedExternal): LinkedProvider[] {
    const names = this.selection.providers.get(dependency)
    const providers = dependency.providers
    if (!names || !providers) {
      return []
    }
    const used: LinkedProvider[] = []
    for (const name in providers) {
      if (names.has(name)) {
        used.push(providers[name])
      }
    }
    return used
  }

  private async importExternal(
    dependency: LinkedExternal | LinkedModuleError,
    importer?: ModuleInstance,
  ): Promise<any> {
    if ('error' in dependency) {
      throw this.toImportError(dependency, importer)
    }
    const key = this.externalKey(dependency.externalize, dependency.type, importer)
    const cached = this.externals.get(key)
    if (cached !== undefined) {
      return cached
    }
    const vitest = this.options.getVitestExternal?.(dependency.externalize)
    const loading = this.options.evaluator.runExternalModule(
      vitest?.externalize ?? dependency.externalize,
      { commonjs: dependency.type === 'commonjs', nodeMode: !!importer?.record.module.nodeMode },
    )
    this.externalImports.add(loading)
    try {
      const namespace = await loading
      this.externals.set(key, namespace)
      return namespace
    } finally {
      this.externalImports.delete(loading)
    }
  }

  private toImportError(
    dependency: LinkedModuleError,
    importer: ModuleInstance | undefined,
  ): unknown {
    if (!importer) {
      return dependency.error
    }
    const module = importer.record.module
    for (const [specifier, value] of module.imports) {
      if (value === dependency) {
        return toModuleNotFoundError(dependency.error, specifier, module.file || module.id)
      }
    }
    return dependency.error
  }
}

function createTopLevelAwaitMessage(id: string): string {
  return (
    `[vitest] "${id}" cannot run synchronously, because it or one of its imports has top-level await. ` +
    `Use "vi.importActual", "vi.importMock" or "await importOriginal()" in an async "vi.mock" factory instead.`
  )
}

function findImport(record: ModuleRecord, specifier: string): number | undefined {
  const index = record.module.imports.findIndex(([value]) => value === specifier)
  return index === -1 ? undefined : index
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
