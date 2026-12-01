import type { ManualMockedModule, MockedModule } from '@vitest/mocker'
import type {
  LoaderError,
  LoaderExternal,
  LoaderMockPath,
  LoaderProvider,
  LoaderReplaced,
} from '../../../types/moduleLoader'
import type { LoaderContext } from './evaluator'
import type { ModuleGraph, ModuleGraphClient } from './graph'
import type { ImportTarget } from './record'
import type { LoaderEvaluator, LoaderMocks, ModuleInstance, ModuleLoaderOptions } from './types'
import { AutomockedModule, RedirectedModule } from '@vitest/mocker'
import { cleanUrl, noop } from '@vitest/utils/helpers'
import { dirname, resolve } from 'pathe'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../../utils/modules'
import { withInlineSourceMap } from '../../../utils/moduleSourceMap'
import { normalizeModuleId } from '../bareModuleMocker'
import { isPrimitive } from '../moduleEvaluator'
import { toModuleNotFoundError } from '../utils'
import { toCommonJsNamespace } from './evaluator'
import {
  exportsName,
  findConflict,
  findExportProblem,
  findStarSource,
  getAmbiguousNames,
  getNames,
  hasKnownNames,
} from './exports'
import { createLinkError, findImportLocation } from './linkError'
import {
  createModuleNamespace,
  isNativeModuleNamespace,
  patchModuleNamespaceCheck,
} from './namespace'
import { isError, isExternal, isReplaced, ModuleRecord } from './record'
import { ModuleSelection } from './selection'
import {
  AsyncExternalError,
  isAncestor,
  isAsyncExternal,
  isRequireAsyncError,
  removeExtension,
  SyncRequestError,
  toFetchResult,
} from './utils'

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
  private graph: ModuleGraph
  private client: ModuleGraphClient
  private instances = new Map<ModuleRecord, ModuleInstance>()
  private resets = 0
  private externals = new Map<string, any>()
  // `require` throws for a file that Node loads for one of these
  private externalImports = new Set<Promise<unknown>>()
  private providerNamespaces = new WeakMap<LoaderExternal, Record<string, unknown>>()
  private commonJsNamespaces = new WeakMap<object, Record<string, unknown>>()
  // the instance of each namespace, `export *` links to it and benchmark mode reports its module
  private namespaceInstances = new WeakMap<object, ModuleInstance>()
  // the records that the modules of this loader can import
  private entered = new Set<ModuleRecord>()
  // a module that a mock replaces is in the static graph, the imports run in order before the module
  private mocked = new Set<ModuleRecord>()
  // the `__mocks__` files that redirect mocks load
  private redirects = new Map<string, ImportTarget>()
  // modules that a static mock replaced, with the original once it is needed
  private replaced = new Map<string, { target: LoaderReplaced; importer: string }>()
  private originals = new Map<string, ImportTarget>()
  private loadingOriginals = new Map<string, Promise<ImportTarget>>()
  private staticMockTargets = new Set<string>()
  // a factory that runs before a module reads it throws at the read
  private factoryErrors = new WeakMap<MockedModule, unknown>()

  private selection: ModuleSelection

  constructor(private options: ModuleLoaderOptions) {
    this.graph = options.graph
    this.client = {
      fetchModuleGraph: options.fetchModuleGraph,
      canRequire: (id) => options.evaluator.canRequireExternalModule(id),
    }
    this.selection = new ModuleSelection(this.graph)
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
  private selectRoot(target: ImportTarget): void {
    if (target instanceof ModuleRecord) {
      this.selection.root(target)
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
  ): Promise<ImportTarget> {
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
    let resolved = this.graph.getTarget(key)
    if (resolved === undefined || (original && isReplaced(resolved))) {
      // like the module runner, a module that a factory or a `__mocks__` file replaces is not fetched
      const mock = original ? undefined : this.options.mocks?.findMock(normalizeModuleId(url), url)
      if (mock?.type === 'manual' || mock?.type === 'redirect') {
        const target: LoaderReplaced = { mocked: mock.id, url }
        this.addReplaced(target, importer ?? url)
        return target
      }
      const resolvingModules = this.options.tracking?.resolvingModules()
      resolvingModules?.add(url)
      try {
        resolved = await this.graph.load(url, importer, key, original, this.client)
      } finally {
        resolvingModules?.delete(url)
      }
    }
    this.enter(resolved, importer ?? url)
    this.selectRoot(resolved)
    return resolved
  }

  // adds the records that the target imports, the modules of other loaders
  // and their mocks do not change how the modules of this loader run
  private enter(target: ImportTarget, importer: string): void {
    const stack: ModuleRecord[] = []
    const add = (target: ImportTarget, importer: string) => {
      if (isReplaced(target)) {
        const original = this.originals.get(target.mocked)
        if (original === undefined) {
          this.addReplaced(target, importer)
          return
        }
        target = original
      }
      if (target instanceof ModuleRecord && !this.entered.has(target)) {
        this.entered.add(target)
        stack.push(target)
      }
    }
    add(target, importer)
    if (!stack.length) {
      return
    }
    const added: ModuleRecord[] = []
    while (stack.length) {
      const record = stack.pop()!
      added.push(record)
      const name = record.path
      for (const next of record.targets) {
        add(next, name)
      }
    }
    // a mock can replace a module that cannot load, so these modules check their graph later
    if (!added.some((record) => record.hoistedMocks)) {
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
      for (const target of record.targets) {
        if (target instanceof ModuleRecord) {
          visit(target)
        }
      }
      linkOrder.push(record)
    }
    visit(root)
    for (const record of order) {
      for (let index = 0; index < record.targets.length; index++) {
        const target = record.targets[index]
        const specifier = record.imports[index][0]
        if (isError(target) && !this.findMock(target, specifier)) {
          throw toModuleNotFoundError(target.error, specifier, record.path)
        }
      }
    }
    for (const record of linkOrder) {
      const imports = record.imports
      for (let index = 0; index < imports.length; index++) {
        const names = imports[index][2]
        const source = record.targets[index]
        if (!names || !(source instanceof ModuleRecord)) {
          continue
        }
        const specifier = imports[index][0]
        if (!hasKnownNames(source) || this.findMock(source, specifier)) {
          continue
        }
        for (const name of names) {
          const problem = findExportProblem(source, name)
          if (!problem) {
            continue
          }
          const conflict = problem === 'ambiguous' ? findConflict(source, name) : undefined
          throw conflict
            ? this.createLinkError(
                conflict.record,
                conflict.index,
                conflict.record.imports[conflict.index][0],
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
          { ...record.getSource(), file: cleanUrl(record.path) },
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
      for (const [specifier, resolved] of Object.entries(record.mocks ?? {})) {
        this.staticMockTargets.add(normalizeModuleId(resolved?.id ?? specifier))
        this.staticMockTargets.add(resolved?.url ?? specifier)
      }
    }
    if (!this.staticMockTargets.size) {
      return
    }
    const queue: ModuleRecord[] = []
    const mark = (key: string) => {
      for (const record of this.graph.importersOf(key)) {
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
      mark(queue.pop()!.id)
    }
  }

  /**
   * The path of a static `vi.mock` or `vi.unmock` call, resolved by the server.
   * `undefined` if the server did not resolve it.
   */
  getResolvedMock(importer: string, rawId: string): LoaderMockPath | null | undefined {
    return this.graph.getResolvedMock(importer, rawId)
  }

  private getInstance(
    record: ModuleRecord,
    evaluator: LoaderEvaluator,
    scope: Map<ModuleRecord, ModuleInstance>,
  ): ModuleInstance {
    const current = scope.get(record)
    const isCurrentScope = scope === this.instances
    // `vi.resetModules` and the module invalidation remove the exports of the node
    if (current && (!isCurrentScope || current.node.exports === current.exports)) {
      return current
    }
    const node = this.options.evaluatedModules.ensureModule(record.id, record.url)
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
      for (const [index, names] of record.reexports) {
        for (const [name, imported] of names) {
          Object.defineProperty(exports, name, {
            enumerable: true,
            configurable: true,
            get: this.trackExport(
              instance,
              name,
              () => this.readImportBinding(instance, index, imported),
              index,
              imported,
            ),
          })
        }
      }
    }
    this.namespaceInstances.set(exports, instance)
    scope.set(record, instance)
    return instance
  }

  // like evaluated modules, the static imports of a module linked before
  // `vi.resetModules` get the instances of its graph
  private getScope(
    importer: ModuleInstance | undefined,
    mode: RequestMode,
  ): Map<ModuleRecord, ModuleInstance> {
    const resets = this.options.evaluatedModules.resets ?? 0
    if (resets !== this.resets) {
      this.resets = resets
      const instances = new Map<ModuleRecord, ModuleInstance>()
      // the modules that the reset keeps
      for (const [record, instance] of this.instances) {
        if (instance.node.exports === instance.exports) {
          instances.set(record, instance)
        }
      }
      this.instances = instances
    }
    return importer && (mode === 'static' || mode === 'walk') ? importer.scope : this.instances
  }

  // the evaluation replaces every placeholder with the getter of the binding
  private definePlaceholders(instance: ModuleInstance): void {
    const names = getNames(instance.record)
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
    const exports = instance.record.exports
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
    for (const index of exports.star) {
      const source = this.peekImport(instance, index)
      if (source && 'instance' in source) {
        const record = source.instance.record
        const exported = hasKnownNames(record)
          ? exportsName(record, name)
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
  private readImportBinding(instance: ModuleInstance, index: number, name: string | null): unknown {
    const source = this.peekImport(instance, index)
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
    index: number,
  ): { instance: ModuleInstance } | { namespace: Record<string, any> } | undefined {
    const target = instance.record.targets[index]
    if (target instanceof ModuleRecord) {
      return { instance: this.getInstance(target, instance.evaluator, instance.scope) }
    }
    if (isExternal(target)) {
      const namespace = this.externals.get(
        this.externalKey(target.externalize, target.type, instance),
      )
      return namespace && { namespace }
    }
  }

  // a generator creates the scope of the module and runs its export definitions,
  // the rest of the module runs when the module is evaluated
  private instantiate(instance: ModuleInstance): void {
    const offset = instance.record.exportsEnd
    const code = this.getCode(instance)
    if (offset === undefined || code.slice(offset, offset + YIELD.length) !== YIELD_SLOT) {
      return
    }
    // the placeholders of a lazy module stay until it runs
    if (instance.record.lazy) {
      instance.getters = new Map()
    }
    instance.resume = instance.evaluator.instantiateModule(
      this.createContext(instance),
      `${code.slice(0, offset)}${YIELD}${code.slice(offset + YIELD.length)}`,
      instance.node,
    )
  }

  // like the link of ES modules, a name of `export *` reads the source module, once the line
  // of its import ran
  private linkStarName(instance: ModuleInstance, name: string): boolean {
    const namespaces = instance.starNamespaces
    const exports = instance.record.exports
    if (!namespaces || !exports || exports.names.includes(name)) {
      return false
    }
    const index = findStarSource(instance.record, name)
    const namespace = index === undefined ? undefined : namespaces.get(index)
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
    const exports = record.exports
    const namespaces = instance.starNamespaces
    const names =
      namespaces && exports && namespaces.size === exports.star.length
        ? exports.names
        : getNames(record)
    for (let index = 0; index < names.length; index++) {
      const name = names[index]
      const getter = Reflect.getOwnPropertyDescriptor(instance.exports, name)?.get
      if (!getter || !placeholders.has(getter)) {
        continue
      }
      const source =
        namespaces && exports && !exports.names.includes(name)
          ? findStarSource(record, name)
          : undefined
      if (source === undefined || !namespaces?.has(source)) {
        Reflect.deleteProperty(instance.exports, name)
      }
    }
  }

  private request(
    record: ModuleRecord,
    importer: ModuleInstance | undefined,
    mode: RequestMode,
    eager: boolean,
    evaluator: LoaderEvaluator | undefined,
  ): any {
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
        throw new SyncRequestError(createTopLevelAwaitMessage(record.id))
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

  private requestImport(instance: ModuleInstance, index: number, mode: RequestMode): any {
    const record = instance.record
    return this.requestDependency(instance, record.imports[index][0], record.targets[index], mode)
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
    const record = instance.record
    const indexes: number[] = []
    for (let index = 0; index < record.targets.length; index++) {
      const target = record.targets[index]
      if (!(target instanceof ModuleRecord) || !this.isLazy(target) || this.needsWalk(target)) {
        indexes.push(index)
      }
    }
    const done = () => {
      instance.walking = false
      instance.parent = undefined
      instance.walkPromise = undefined
    }
    let pending: Promise<unknown> | undefined
    try {
      if (canWait && record.async) {
        pending = this.requestAll(instance, indexes, 'walk')
      } else {
        for (const index of indexes) {
          this.requestImport(instance, index, 'static')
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
  // because `import()` does not tell when the external reaches its first `await`.
  // Without `indexes`, every import of the module is requested
  private requestAll(
    instance: ModuleInstance,
    indexes: number[] | undefined,
    mode: RequestMode,
    start = 0,
    pending: Promise<unknown>[] = [],
  ): Promise<unknown> | undefined {
    const count = indexes ? indexes.length : instance.record.imports.length
    for (let position = start; position < count; position++) {
      const waiting = this.waitForExternals()
      if (waiting) {
        return waiting.then(() => this.requestAll(instance, indexes, mode, position, pending))
      }
      const value = this.requestImport(instance, indexes ? indexes[position] : position, mode)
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
    const include = run ? undefined : (index: number) => this.isWalked(instance.record, index)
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

  // the import of a walk runs now: it is not a lazy module, or its graph has modules that run
  private isWalked(record: ModuleRecord, index: number): boolean {
    const target = record.targets[index]
    if (!(target instanceof ModuleRecord)) {
      return true
    }
    return (
      !this.isLazy(target) ||
      this.needsWalk(target) ||
      this.mocked.has(target) ||
      !!this.findMock(target, record.imports[index][0])
    )
  }

  private requestInOrder(
    instance: ModuleInstance,
    include: ((index: number) => boolean) | undefined,
    mode: RequestMode,
    start = 0,
  ): Promise<void> | void {
    const count = instance.record.imports.length
    for (let index = start; index < count; index++) {
      if (include && !include(index)) {
        continue
      }
      const waiting = mode === 'static' ? undefined : this.waitForExternals()
      if (waiting) {
        return waiting.then(() => this.requestInOrder(instance, include, mode, index))
      }
      const value = this.requestImport(instance, index, mode)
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
        instance.evaluator.runModule(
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
      const pending = instance.record.hoistedMocks
        ? undefined
        : this.mocked.has(instance.record)
          ? this.requestInOrder(instance, undefined, 'walk')
          : this.requestAll(instance, undefined, 'walk')
      const run = () =>
        this.afterExternals(() => {
          // a module with hoisted mocks reads each import when it waits for it
          const waiting = instance.record.hoistedMocks ? undefined : this.runFactoriesOf(instance)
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
    return instance.evaluator.runModule(
      this.createContext(instance),
      this.getCode(instance),
      instance.node,
      instance.record.topLevelAwait,
    )
  }

  private getCode(instance: ModuleInstance): string {
    const source = instance.record.getSource()
    instance.node.meta ??= toFetchResult(instance.record, source)
    // a debugger reads the source map from the code
    return this.options.inlineSourceMap?.() ? withInlineSourceMap(source).code : source.code
  }

  // a module with only import and export-from declarations is not compiled,
  // with coverage it runs as code, so coverage reports it
  private hasNoCode(instance: ModuleInstance): boolean {
    return !!instance.record.reexportOnly && !this.options.compileReexports?.()
  }

  // what the code of a module with only import and export-from declarations does
  private runDeclarations(instance: ModuleInstance): void {
    const { imports, exports } = instance.record
    for (let index = 0; index < imports.length; index++) {
      if (exports?.star.includes(index)) {
        this.exportAllFrom(instance, index)
      } else {
        this.importStatic(instance, index)
      }
    }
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
      !instance.record.exports ||
      instance.record.exports.star.length ||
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
    const record = instance.record
    const meta = this.options.createImportMeta(cleanUrl(record.path))
    if (meta instanceof Promise) {
      throw new TypeError(
        '[vitest] "createImportMeta" must be synchronous with "experimental.lazyImports".',
      )
    }
    const exports = instance.exports
    return {
      import: (index, wait) => this.importStatic(instance, index, wait),
      dynamicImport: (specifier) => this.importDynamic(instance, specifier),
      exports,
      exportAll: (index, wait) => this.exportAllFrom(instance, index, wait),
      defineExports: (...definitions) => {
        for (let index = 0; index < definitions.length; index += 2) {
          const name = definitions[index]
          const getter = definitions[index + 1]
          if (typeof name !== 'string' || typeof getter !== 'function') {
            continue
          }
          if (name === 'default' && record.exports?.anonymousDefault) {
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
  // the module and the name that it reads. `from` is the index of an import or a namespace
  private trackExport(
    instance: ModuleInstance,
    name: string,
    getter: () => unknown,
    from?: number | object,
    imported: string | null = name,
  ): () => unknown {
    const tracker = this.options.getterTracker?.()
    if (!tracker) {
      return getter
    }
    let moduleId: string | undefined
    if (typeof from === 'number') {
      const target = instance.record.targets[from]
      moduleId =
        target instanceof ModuleRecord
          ? target.id
          : isExternal(target)
            ? target.externalize
            : instance.record.imports[from][0]
    } else if (from) {
      moduleId = this.namespaceInstances.get(from)?.record.id
    }
    return tracker.track(
      instance.record.id,
      name,
      getter,
      moduleId === undefined ? undefined : { moduleId, exportName: imported },
    )
  }

  // like rolldown, an importer outside of node mode gets `module.exports.default` as the
  // default export of an inlined CommonJS module with `__esModule`
  private interopCommonJs(
    target: ImportTarget,
    importer: ModuleInstance | undefined,
    value: any,
  ): any {
    if (!(target instanceof ModuleRecord) || !target.commonjs || importer?.record.nodeMode) {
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
  private linkReexports(instance: ModuleInstance, index: number, namespace: any): void {
    const names = instance.record.reexports?.get(index)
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
          index,
          imported,
        ),
      })
    }
  }

  // the names of a lazy module link to the source when they are read, see `linkStarName`,
  // otherwise the names of the source are copied after the line runs
  private exportAllFrom(instance: ModuleInstance, index: number, wait = false): unknown {
    const link = (namespace: unknown) => {
      const source =
        typeof namespace === 'object' && namespace !== null
          ? this.namespaceInstances.get(namespace)
          : undefined
      if (
        source &&
        instance.record.lazy &&
        source.record === instance.record.targets[index] &&
        this.hasAllNames(source)
      ) {
        ;(instance.starNamespaces ??= new Map()).set(index, source.exports)
      } else {
        this.exportAll(instance, namespace)
      }
    }
    const value = this.importStatic(instance, index, wait)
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
      hasKnownNames(instance.record) &&
      Object.keys(instance.exports).length === getNames(instance.record).length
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
    const known = hasKnownNames(record)
    // without known names, two sources give the same binding if they give the same value
    const ambiguous = known ? getAmbiguousNames(record) : (instance.ambiguousNames ??= new Set())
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
  private importStatic(instance: ModuleInstance, index: number, wait = false): any {
    if (!wait) {
      const value = this.requestImport(instance, index, 'static')
      this.linkReexports(instance, index, value)
      return value
    }
    // like a dynamic import, a `vi.doMock` call before it applies
    const request = () => {
      if (!instance.linkChecked) {
        instance.linkChecked = true
        this.checkLinks(instance.record, undefined)
      }
      return this.afterExternals(() => this.requestImport(instance, index, 'walk'))
    }
    const registering = this.applyPendingMocks('walk')
    const requested = registering ? registering.then(request) : request()
    const value = instance.record.reexports?.has(index)
      ? Promise.resolve(requested).then((namespace) => {
          this.linkReexports(instance, index, namespace)
          return namespace
        })
      : requested
    // the code of the module that a step imports runs after its last import
    if (instance.parent || index !== instance.record.imports.length - 1) {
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
    const record = instance.record
    // a static import of the module has the same specifier
    const index = findImport(record, specifier)
    let target = index === undefined ? undefined : record.targets[index]
    if (target === undefined) {
      const url = specifier[0] === '.' ? resolve(dirname(record.url), specifier) : specifier
      target = await this.load(url, record.path)
      ;(record.dynamicImports ??= new Map()).set(specifier, target)
    }
    await this.prepareMocks()
    const loaded = target
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestDependency(instance, specifier, loaded, 'dynamic')),
      instance,
    )
  }

  private requestDependency(
    importer: ModuleInstance | undefined,
    specifier: string,
    target: ImportTarget,
    mode: RequestMode,
    evaluator?: LoaderEvaluator,
  ): any {
    const mock = this.findMock(target, specifier)
    if (mock && !this.usesOriginal(mock, this.getScope(importer, mode))) {
      return this.requestMock(mock, target, importer, mode)
    }
    const value = this.interopCommonJs(
      target,
      importer,
      this.requestOriginal(importer, target, mode, mode === 'root', evaluator),
    )
    if (
      !importer ||
      (mode !== 'static' && mode !== 'walk') ||
      !isExternal(target) ||
      target.type !== 'module'
    ) {
      return value
    }
    // like Vite, an ES module that Node loads is checked when it loads
    const check = (namespace: any) => {
      if (!isNativeModuleNamespace(namespace)) {
        return namespace
      }
      const index = findImport(importer.record, specifier)
      for (const name of (index === undefined ? undefined : importer.record.imports[index][2]) ??
        []) {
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
    target: ImportTarget,
    mode: RequestMode,
    eager = mode === 'root',
    evaluator?: LoaderEvaluator,
  ): any {
    try {
      return this.loadOriginalModule(importer, target, mode, eager, evaluator)
    } catch (error) {
      if (mode === 'static' || !(error instanceof AsyncExternalError)) {
        throw error
      }
      // this import can wait, and the modules between it and the external did not run their
      // own code: they are requested again and wait for `import()` at the import of the external
      return this.requestOriginal(importer, target, mode, eager, evaluator)
    }
  }

  private loadOriginalModule(
    importer: ModuleInstance | undefined,
    target: ImportTarget,
    mode: RequestMode,
    eager: boolean,
    evaluator: LoaderEvaluator | undefined,
  ): any {
    if (target instanceof ModuleRecord) {
      return this.request(target, importer, mode, eager, evaluator)
    }
    if (isReplaced(target)) {
      const original = this.originals.get(target.mocked)
      if (original !== undefined) {
        return this.requestOriginal(importer, original, mode, eager, evaluator)
      }
      if (mode === 'static') {
        throw this.createReplacedError(target.url, importer)
      }
      const replaced = this.replaced.get(target.mocked)
      return this.loadOriginal(target, replaced?.importer)
        .then(() => this.loadOriginals())
        .then(() => this.requestOriginal(importer, target, mode, eager, evaluator))
    }
    if (mode === 'dynamic' || mode === 'root') {
      return this.importExternal(target, importer)
    }
    if (mode === 'walk' && isExternal(target)) {
      const pending = this.importAsyncExternal(target, importer)
      if (pending) {
        return pending
      }
    }
    return this.loadDependency(target, importer)
  }

  // `require` cannot load these externals, so the async importer waits for `import()`
  private importAsyncExternal(
    target: LoaderExternal,
    importer: ModuleInstance | undefined,
  ): Promise<any> | undefined {
    const externals = target.providers ? this.getUsedProviders(target) : [target]
    const pending = externals
      .filter(
        (external) =>
          isAsyncExternal(external, (id) => this.graph.canRequire(id, this.client)) &&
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
    return Promise.all(pending).then(() => this.loadDependency(target, importer))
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

  private findMock(target: ImportTarget, specifier: string): MockedModule | undefined {
    const mocks = this.options.mocks
    if (!mocks?.hasRegisteredMocks()) {
      return undefined
    }
    return mocks.findMock(...this.graph.getMockKeys(target, specifier))
  }

  // a factory imports the module that it mocks, or the original
  // module (or its `__mocks__` file) imports itself in a cycle
  private usesOriginal(mock: MockedModule, scope: Map<ModuleRecord, ModuleInstance>): boolean {
    if (mock.type === 'automock' || mock.type === 'autospy') {
      return false
    }
    const mocker = this.mocks
    if (mocker.isResolvingMock(mocker.getMockPath(mock.id))) {
      return true
    }
    const original = this.graph.get(mock.id)
    if (original && scope.get(original)?.status === 'evaluating') {
      return true
    }
    if (mock.type === 'redirect') {
      const redirect = this.redirects.get(mock.redirect)
      return redirect instanceof ModuleRecord && scope.get(redirect)?.status === 'evaluating'
    }
    return false
  }

  private requestMock(
    mock: MockedModule,
    target: ImportTarget,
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
    return this.requestAutomock(mock, target, importer, mode)
  }

  // the original module runs when the test reads an export of the mock,
  // unless its imports wait for a factory
  private requestAutomock(
    mock: MockedModule,
    target: ImportTarget,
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
    const original = target instanceof ModuleRecord ? target : undefined
    if (
      original &&
      this.isLazy(original) &&
      !original.async &&
      !this.mocked.has(original) &&
      hasKnownNames(original)
    ) {
      let filled = false
      for (const name of getNames(original)) {
        Object.defineProperty(exports, name, {
          enumerable: true,
          configurable: true,
          get: () => {
            if (!filled) {
              const value = this.withoutRestart(() =>
                this.requestOriginal(importer, target, 'static', true),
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
      const value = this.requestOriginal(importer, target, mode, true)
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
      if (target instanceof ModuleRecord) {
        redirected.set(target.id, [...(redirected.get(target.id) ?? []), mock])
      }
    }
    const marked = new Set<ModuleRecord>()
    const queue: ModuleRecord[] = []
    const markImporters = (id: string, url: string) => {
      for (const key of [id, url]) {
        for (const record of this.graph.importersOf(key)) {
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
      markImporters(record.id, record.url)
      for (const mock of redirected.get(record.id) ?? []) {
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
    const { imports, targets } = instance.record
    for (let index = 0; index < imports.length; index++) {
      const mock = this.findMock(targets[index], imports[index][0])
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
      for (const record of this.graph.importersOf(key)) {
        if (!this.entered.has(record)) {
          continue
        }
        const instance = this.instances.get(record)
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

  private loadRedirect(redirect: string): Promise<ImportTarget> {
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

  private addReplaced(target: LoaderReplaced, importer: string): void {
    if (!this.originals.has(target.mocked) && !this.loadingOriginals.has(target.mocked)) {
      this.replaced.set(target.mocked, { target, importer })
    }
  }

  // a replaced module is loaded when no factory or `__mocks__` file replaces it anymore,
  // and the graph of the original can import modules that the mocks of other files replaced
  private async loadOriginals(): Promise<void> {
    for (;;) {
      const pending = Array.from(this.loadingOriginals.values())
      for (const { target, importer } of this.replaced.values()) {
        // a static `vi.mock` of the graph registers it when its module runs,
        // the walk loads the original if a `vi.unmock` removes the mock
        if (this.staticMockTargets.has(target.mocked) || this.staticMockTargets.has(target.url)) {
          continue
        }
        const mock = this.findMock(target, target.url)
        if (mock?.type !== 'manual' && mock?.type !== 'redirect') {
          pending.push(this.loadOriginal(target, importer))
        }
      }
      if (!pending.length) {
        return
      }
      await Promise.all(pending)
    }
  }

  private loadOriginal(
    target: LoaderReplaced,
    importer: string | undefined,
  ): Promise<ImportTarget> {
    const linking = this.loadingOriginals.get(target.mocked)
    if (linking) {
      return linking
    }
    this.replaced.delete(target.mocked)
    const save = (original: ImportTarget) => {
      this.loadingOriginals.delete(target.mocked)
      this.originals.set(target.mocked, original)
      return original
    }
    const promise = this.load(target.url, importer, true).then(save, (error) => save({ error }))
    this.loadingOriginals.set(target.mocked, promise)
    return promise
  }

  async importActual(rawId: string, importer: string): Promise<any> {
    const target = await this.loadMocked(rawId, importer)
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestOriginal(undefined, target, 'dynamic')),
      undefined,
    )
  }

  async importMock(rawId: string, importer: string): Promise<any> {
    const target = await this.loadMocked(rawId, importer)
    return this.afterPendingFactories(
      this.afterExternals(() => this.loadMock(rawId, target, 'dynamic')),
      undefined,
    )
  }

  requireActual(rawId: string, importer: string): any {
    const target =
      this.enterRequired(importer, rawId, 'requireActual') ??
      this.resolveInGraph(rawId, importer, 'vi.requireActual', 'vi.importActual')
    return this.withoutRestart(() => this.requestOriginal(undefined, target, 'static'))
  }

  requireMock(rawId: string, importer: string): any {
    const target =
      this.enterRequired(importer, rawId, 'requireMock') ??
      this.resolveInGraph(rawId, importer, 'vi.requireMock', 'vi.importMock')
    return this.withoutRestart(() => this.loadMock(rawId, target, 'static'))
  }

  // the server adds the module of a static path to the graph of the file, it is linked when the call needs it
  private enterRequired(
    importer: string,
    rawId: string,
    method: 'requireActual' | 'requireMock',
  ): ImportTarget | undefined {
    const target = this.graph.getRequired(importer, rawId, method)
    if (target !== undefined) {
      this.enter(target, importer)
      this.selectRoot(target)
    }
    return target
  }

  private async loadMocked(rawId: string, importer: string): Promise<ImportTarget> {
    await this.resolveMocks()
    // a factory usually loads the path of its own `vi.mock` call
    const resolved = this.getResolvedMock(importer, rawId)
    const url =
      resolved === undefined
        ? (await this.mocks.resolveId(rawId, importer)).url
        : (resolved?.url ?? rawId)
    const target = await this.load(url, importer, true)
    await this.prepareMocks()
    return target
  }

  // like `vi.importMock`, a module without a registered mock gets its `__mocks__` file or a new automock
  private loadMock(rawId: string, target: ImportTarget, mode: RequestMode): any {
    const mocker = this.mocks
    let mock = this.findMock(target, rawId)
    if (!mock) {
      const record = target instanceof ModuleRecord ? target : undefined
      const id = normalizeModuleId(
        record ? record.id : isExternal(target) ? target.externalize : rawId,
      )
      const external = record && !mocker.isExternalPath(record.path) ? null : rawId
      const redirect = mocker.findMockRedirect(id, external, rawId)
      mock = redirect
        ? new RedirectedModule(rawId, id, rawId, redirect)
        : new AutomockedModule(rawId, id, rawId)
    }
    if (mock.type !== 'automock' && mock.type !== 'autospy') {
      return this.requestMock(mock, target, undefined, mode)
    }
    const type = mock.type
    const create = (original: Record<string, any>) => mocker.mockObject(original, type)
    const original = this.requestOriginal(undefined, target, mode, true)
    return original instanceof Promise ? original.then(create) : create(original)
  }

  // a path that is not static is found without the server, so the module must be in the graph already
  private resolveInGraph(
    rawId: string,
    importer: string,
    api: string,
    asyncApi: string,
  ): ImportTarget {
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
        this.loadedHere(this.graph.get(resolved.id)) ??
        this.loadedHere(this.graph.getTarget(resolved.url)) ??
        this.originals.get(resolved.id) ??
        this.replaced.get(resolved.id)?.target ??
        (this.externals.has(id) || this.externals.has(`${id}\0node`)
          ? { externalize: id, type: 'module' as const }
          : undefined)
      if (loaded !== undefined) {
        return loaded
      }
    }
    const record = this.graph.getImporter(importer)
    const loaded = record && this.findImport(record, rawId)
    if (loaded !== undefined) {
      return loaded
    }
    throw new SyncRequestError(
      `[vitest] "${rawId}" is not in the module graph of the test file, so "${api}" in "${importer}" ` +
        `cannot return it. Use "${asyncApi}" instead.`,
    )
  }

  private findImport(record: ModuleRecord, rawId: string): ImportTarget | undefined {
    const importer = record.path
    if (rawId[0] !== '.' && rawId[0] !== '/') {
      const index = findImport(record, rawId)
      return index === undefined
        ? this.loadedHere(this.graph.getTarget(`${importer}\0${rawId}`))
        : record.targets[index]
    }
    const url = rawId[0] === '.' ? resolve(dirname(record.url), rawId) : rawId
    const loaded = this.loadedHere(this.graph.getTarget(url))
    if (loaded !== undefined) {
      return loaded
    }
    const isSamePath = (specifier: string) => {
      const path = cleanUrl(specifier)
      const base = path[0] === '.' ? resolve(dirname(record.url), path) : path
      return (
        base === url || removeExtension(base) === url || removeExtension(base) === `${url}/index`
      )
    }
    for (let index = 0; index < record.imports.length; index++) {
      const found = isSamePath(record.imports[index][0])
        ? this.loadedHere(record.targets[index])
        : undefined
      if (found !== undefined) {
        return found
      }
    }
    for (const [specifier, target] of record.dynamicImports ?? []) {
      const found = isSamePath(specifier) ? this.loadedHere(target) : undefined
      if (found !== undefined) {
        return found
      }
    }
  }

  // the modules that only other loaders loaded are not loaded here
  private loadedHere(target: ImportTarget | undefined): ImportTarget | undefined {
    return !(target instanceof ModuleRecord) || this.entered.has(target) ? target : undefined
  }

  private createAsyncFactoryError(mock: MockedModule, importer: ModuleInstance | undefined): Error {
    const module = importer ? importer.record.path : undefined
    return new Error(
      `[vitest] The factory of "${mock.raw}" returns a promise that did not resolve before ` +
        `${module ? `"${module}"` : 'the module'} read it. Import the module again after the mock is added, ` +
        `or return the exports from the factory without a promise.`,
    )
  }

  private createReplacedError(url: string, importer: ModuleInstance | undefined): Error {
    const module = importer ? importer.record.path : undefined
    return new SyncRequestError(
      `[vitest] "${url}" is not in the module graph of the test file, because a mock replaced it when ` +
        `${module ? `"${module}"` : 'the module'} was imported. Import the module again after the mock changes.`,
    )
  }

  private loadDependency(
    target: LoaderExternal | LoaderError,
    importer: ModuleInstance | undefined,
  ): any {
    if ('error' in target) {
      throw this.toImportError(target, importer)
    }
    if (target.providers) {
      return this.getProviderNamespace(target, target.providers)
    }
    return this.requireExternal(target.externalize, target.type, importer)
  }

  private requireExternal(
    externalize: string,
    type: LoaderExternal['type'],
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
        !!importer?.record.nodeMode,
      )
    } catch (error) {
      // `require` checks the graph of an ES module before a module of the graph runs
      if (type === 'module' && isRequireAsyncError(error)) {
        const message = createTopLevelAwaitMessage(externalize)
        // the importers of a known external wait for `import()`, so only a new one starts requests again
        throw this.graph.markAsyncExternal(externalize)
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
    type: LoaderExternal['type'],
    importer: ModuleInstance | undefined,
  ): string {
    return type === 'commonjs' && importer?.record.nodeMode ? `${externalize}\0node` : externalize
  }

  // a package without side effects runs only the files of the names that the code reads:
  // the files of the selected names run with the importer, a read runs the file of another name
  private getProviderNamespace(
    target: LoaderExternal,
    providers: Record<string, LoaderProvider>,
  ): Record<string, unknown> {
    let namespace = this.providerNamespaces.get(target)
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
      this.providerNamespaces.set(target, namespace)
    }
    for (const provider of this.getUsedProviders(target)) {
      this.requireExternal(provider.externalize, 'module', undefined)
    }
    return namespace
  }

  // in the order of the names in the import declaration
  private getUsedProviders(target: LoaderExternal): LoaderProvider[] {
    const names = this.selection.providers.get(target)
    const providers = target.providers
    if (!names || !providers) {
      return []
    }
    const used: LoaderProvider[] = []
    for (const name in providers) {
      if (names.has(name)) {
        used.push(providers[name])
      }
    }
    return used
  }

  private async importExternal(
    target: LoaderExternal | LoaderError,
    importer?: ModuleInstance,
  ): Promise<any> {
    if ('error' in target) {
      throw this.toImportError(target, importer)
    }
    const key = this.externalKey(target.externalize, target.type, importer)
    const cached = this.externals.get(key)
    if (cached !== undefined) {
      return cached
    }
    const vitest = this.options.getVitestExternal?.(target.externalize)
    const loading = this.options.evaluator.runExternalModule(
      vitest?.externalize ?? target.externalize,
      { commonjs: target.type === 'commonjs', nodeMode: !!importer?.record.nodeMode },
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

  private toImportError(target: LoaderError, importer: ModuleInstance | undefined): unknown {
    if (!importer) {
      return target.error
    }
    const record = importer.record
    const index = record.targets.indexOf(target)
    return index === -1
      ? target.error
      : toModuleNotFoundError(target.error, record.imports[index][0], record.path)
  }
}

function createTopLevelAwaitMessage(id: string): string {
  return (
    `[vitest] "${id}" cannot run synchronously, because it or one of its imports has top-level await. ` +
    `Use "vi.importActual", "vi.importMock" or "await importOriginal()" in an async "vi.mock" factory instead.`
  )
}

function findImport(record: ModuleRecord, specifier: string): number | undefined {
  const index = record.imports.findIndex(([value]) => value === specifier)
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
