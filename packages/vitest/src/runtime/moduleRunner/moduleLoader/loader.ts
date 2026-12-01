import type { ManualMockedModule, MockedModule } from '@vitest/mocker'
import type {
  LoaderError,
  LoaderExternal,
  LoaderMockPath,
  LoaderReplaced,
} from '../../../types/moduleLoader'
import type { GetterTracker } from '../../getter-tracker'
import type { LoaderContext } from './evaluator'
import type { ModuleGraph, ModuleGraphClient } from './graph'
import type { InstanceHost } from './instance'
import type { ImportTarget } from './record'
import type { LoaderEvaluator, LoaderMocks, ModuleLoaderOptions } from './types'
import { AutomockedModule, RedirectedModule } from '@vitest/mocker'
import { cleanUrl, noop } from '@vitest/utils/helpers'
import { dirname, resolve } from 'pathe'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../../utils/modules'
import { withInlineSourceMap } from '../../../utils/moduleSourceMap'
import { normalizeModuleId } from '../bareModuleMocker'
import { isPrimitive } from '../moduleEvaluator'
import { toModuleNotFoundError } from '../utils'
import { toCommonJsNamespace } from './evaluator'
import { findConflict, findExportProblem, getNames, hasKnownNames } from './exports'
import { ExternalModules } from './externals'
import { isAncestor, ModuleInstance } from './instance'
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
  createTopLevelAwaitMessage,
  removeExtension,
  SyncRequestError,
  toFetchResult,
  withoutRestart,
} from './utils'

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
export class ModuleLoader implements InstanceHost {
  private graph: ModuleGraph
  private client: ModuleGraphClient
  private instances = new Map<ModuleRecord, ModuleInstance>()
  private resets = 0
  private externals: ExternalModules
  private commonJsNamespaces = new WeakMap<object, Record<string, unknown>>()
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
    this.externals = new ExternalModules({
      evaluator: options.evaluator,
      graph: this.graph,
      client: this.client,
      usedProviders: this.selection.providers,
      getVitestExternal: options.getVitestExternal,
    })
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
      this.externals.after(() => this.requestDependency(undefined, url, root, 'root', evaluator)),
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
    const instance = new ModuleInstance(this, record, node, evaluator, scope)
    if (isCurrentScope) {
      node.exports = instance.exports
      node.evaluated = false
      node.promise = undefined
    }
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

  evaluateAtRead(instance: ModuleInstance): void {
    withoutRestart(() => this.evaluate(instance, undefined))
  }

  getImportInstance(record: ModuleRecord, importer: ModuleInstance): ModuleInstance {
    return this.getInstance(record, importer.evaluator, importer.scope)
  }

  getExternalNamespace(
    external: LoaderExternal,
    importer: ModuleInstance,
  ): Record<string, any> | undefined {
    return this.externals.peek(external, importer)
  }

  getterTracker(): GetterTracker | undefined {
    return this.options.getterTracker?.()
  }

  // a generator creates the scope of the module and runs its export definitions,
  // the rest of the module runs when the module is evaluated
  instantiate(instance: ModuleInstance): void {
    const offset = instance.record.exportsEnd
    const code = this.getCode(instance)
    if (offset === undefined || code.slice(offset, offset + YIELD.length) !== YIELD_SLOT) {
      return
    }
    // the placeholders of a lazy module stay until it runs
    if (instance.record.lazy) {
      instance.deferExports()
    }
    instance.resume = instance.evaluator.instantiateModule(
      this.createContext(instance),
      `${code.slice(0, offset)}${YIELD}${code.slice(offset + YIELD.length)}`,
      instance.node,
    )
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
        instance.rewind()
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
      const waiting = this.externals.wait()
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
        instance.rewind()
      } else if (run) {
        instance.fail(error)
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
    const promise = pending.then(() => this.externals.after(done), fail)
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
      const waiting = mode === 'static' ? undefined : this.externals.wait()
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
        instance.rewind()
      } else {
        instance.fail(error)
      }
      throw error
    }
    this.finish(instance)
    return instance.exports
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
        this.externals.after(() => {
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
        instance.fail(error)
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

  private createContext(instance: ModuleInstance): LoaderContext {
    const meta = this.options.createImportMeta(cleanUrl(instance.record.path))
    if (meta instanceof Promise) {
      throw new TypeError(
        '[vitest] "createImportMeta" must be synchronous with "experimental.lazyImports".',
      )
    }
    return {
      import: (index, wait) => this.importStatic(instance, index, wait),
      dynamicImport: (specifier) => this.importDynamic(instance, specifier),
      exports: instance.exports,
      exportAll: (index, wait) => this.exportAllFrom(instance, index, wait),
      defineExports: (...definitions) => instance.defineExports(definitions),
      meta,
    }
  }

  private finish(instance: ModuleInstance): void {
    instance.walkVersion = this.selection.version
    instance.finish()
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

  // the names of `export *` link to the namespace of the import after the line runs
  private exportAllFrom(instance: ModuleInstance, index: number, wait = false): unknown {
    const value = this.importStatic(instance, index, wait)
    if (value instanceof Promise) {
      return value.then((namespace) => instance.linkStar(index, namespace))
    }
    instance.linkStar(index, value)
  }

  // an import after `vi.mock` can wait, the module awaits it
  private importStatic(instance: ModuleInstance, index: number, wait = false): any {
    if (!wait) {
      const value = this.requestImport(instance, index, 'static')
      instance.linkReexports(index, value)
      return value
    }
    // like a dynamic import, a `vi.doMock` call before it applies
    const request = () => {
      if (!instance.linkChecked) {
        instance.linkChecked = true
        this.checkLinks(instance.record, undefined)
      }
      return this.externals.after(() => this.requestImport(instance, index, 'walk'))
    }
    const registering = this.applyPendingMocks('walk')
    const requested = registering ? registering.then(request) : request()
    const value = instance.record.reexports?.has(index)
      ? Promise.resolve(requested).then((namespace) => {
          instance.linkReexports(index, namespace)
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
      this.externals.after(() => this.requestDependency(instance, specifier, loaded, 'dynamic')),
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
    if (isError(target)) {
      const error = this.toImportError(target, importer)
      if (mode === 'dynamic' || mode === 'root') {
        return Promise.reject(error)
      }
      throw error
    }
    if (mode === 'dynamic' || mode === 'root') {
      return this.externals.import(target, importer)
    }
    if (mode === 'walk') {
      // `require` cannot load some externals, so an importer that can wait uses `import()`
      const pending = this.externals.importAsync(target, importer)
      if (pending) {
        return pending
      }
    }
    return this.externals.load(target, importer)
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
              const value = withoutRestart(() =>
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
      this.externals.after(() => this.requestOriginal(undefined, target, 'dynamic')),
      undefined,
    )
  }

  async importMock(rawId: string, importer: string): Promise<any> {
    const target = await this.loadMocked(rawId, importer)
    return this.afterPendingFactories(
      this.externals.after(() => this.loadMock(rawId, target, 'dynamic')),
      undefined,
    )
  }

  requireActual(rawId: string, importer: string): any {
    const target =
      this.enterRequired(importer, rawId, 'requireActual') ??
      this.resolveInGraph(rawId, importer, 'vi.requireActual', 'vi.importActual')
    return withoutRestart(() => this.requestOriginal(undefined, target, 'static'))
  }

  requireMock(rawId: string, importer: string): any {
    const target =
      this.enterRequired(importer, rawId, 'requireMock') ??
      this.resolveInGraph(rawId, importer, 'vi.requireMock', 'vi.importMock')
    return withoutRestart(() => this.loadMock(rawId, target, 'static'))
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
        (this.externals.has(id) ? { externalize: id, type: 'module' as const } : undefined)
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

function findImport(record: ModuleRecord, specifier: string): number | undefined {
  const index = record.imports.findIndex(([value]) => value === specifier)
  return index === -1 ? undefined : index
}
