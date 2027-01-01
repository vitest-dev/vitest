import type { DeferredRequest, LoaderError, LoaderExternal } from '../../../types/moduleLoader'
import type { GetterTracker } from '../../getter-tracker'
import type { LoaderContext } from './evaluator'
import type { ModuleGraph, ModuleGraphClient } from './graph'
import type { InstanceHost } from './instance'
import type { LinkProblem } from './linkError'
import type { ImportTarget } from './record'
import type { MissingImport } from './selection'
import type { LoaderEvaluator, LoaderMocks, ModuleLoaderOptions, RequestMode } from './types'
import { cleanUrl, isPrimitive, noop } from '@vitest/utils/helpers'
import { dirname, resolve } from 'pathe'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../../utils/modules'
import { withInlineSourceMap } from '../../../utils/moduleSourceMap'
import { toModuleNotFoundError } from '../utils'
import { toCommonJsNamespace } from './evaluator'
import {
  findCircularReexport,
  findConflict,
  findExportProblem,
  getNames,
  hasKnownNames,
} from './exports'
import { ExternalModules } from './externals'
import { createImportMeta } from './importMeta'
import { getOwner, isAncestor, ModuleInstance } from './instance'
import { createLinkError, findImportLocation } from './linkError'
import { isNativeModuleNamespace, patchModuleNamespaceCheck } from './namespace'
import { createDeferredNamespace, ModuleNamespaces } from './namespaces'
import { findImport, isDeferred, isError, isExternal, isReplaced, ModuleRecord } from './record'
import { ModuleSelection } from './selection'
import {
  AsyncExternalError,
  checkImportOptions,
  createTopLevelAwaitMessage,
  NOT_MOCKED,
  removeImportAttributes,
  SyncRequestError,
  toFetchResult,
  withoutRestart,
} from './utils'

// the transform leaves spaces of the same length after the export definitions
const YIELD = 'yield;'
const YIELD_SLOT = ' '.repeat(YIELD.length)

/**
 * Loads the static import graph of a module in one request and evaluates it
 * synchronously. A module without side effects runs before its importer if the code
 * uses its exports. A read of another module without side effects runs it at the read.
 */
export class ModuleLoader implements InstanceHost {
  readonly graph: ModuleGraph
  readonly externals: ExternalModules
  private client: ModuleGraphClient
  private mocks: LoaderMocks | undefined
  private instances = new Map<ModuleRecord, ModuleInstance>()
  private resets = 0
  private namespaces = new ModuleNamespaces()
  private commonJsNamespaces = new WeakMap<object, Record<string, unknown>>()
  private deferredExternals = new Map<string, Record<string, any>>()
  // the records that the modules of this loader can import
  private entered = new Set<ModuleRecord>()
  private selection: ModuleSelection
  private loadingMissing: Promise<void> | undefined
  // the modules that have every module that a read of any of their exports needs
  private complete = new Set<ModuleRecord>()
  // a module with hoisted mocks checks the links after the mocks register
  private checksLinksLater = false

  constructor(private options: ModuleLoaderOptions) {
    this.graph = options.graph
    this.mocks = options.mocks
    this.client = {
      fetchModuleGraph: options.fetchModuleGraph,
      canRequire: (id) =>
        options.evaluator.canRequireExternalModule(
          options.getVitestExternal?.(id)?.externalize ?? id,
        ),
    }
    this.selection = new ModuleSelection(this.graph, (record) => this.isEntered(record))
    this.externals = new ExternalModules({
      evaluator: options.evaluator,
      graph: this.graph,
      client: this.client,
      usedProviders: this.selection.providers,
      getVitestExternal: options.getVitestExternal,
    })
    patchModuleNamespaceCheck()
  }

  isLazy(record: ModuleRecord): boolean {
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

  // the modules of other loaders are not in the graph of this loader
  isEntered(record: ModuleRecord): boolean {
    return this.entered.has(record)
  }

  // the instance of the module after the last `vi.resetModules`
  getCurrentInstance(record: ModuleRecord): ModuleInstance | undefined {
    return this.instances.get(record)
  }

  /**
   * Adds the module and its static graph to the graph of this loader. Other code gets
   * the namespace of the module, so it can read every export.
   */
  use(target: ImportTarget, importer: string): void {
    this.enter(target, importer)
    if (target instanceof ModuleRecord) {
      this.selection.root(target)
    }
  }

  // the modules that run for the first time get the evaluator of the runner
  async import(url: string, evaluator: LoaderEvaluator = this.options.evaluator): Promise<any> {
    await this.mocks?.resolvePending()
    const root = await this.load(url, undefined)
    await this.mocks?.prepare()
    return this.afterPendingFactories(
      this.externals.after(() => this.requestDependency(undefined, url, root, 'root', evaluator)),
      undefined,
    )
  }

  private async afterPendingFactories(
    value: any,
    waiter: ModuleInstance | undefined,
  ): Promise<any> {
    const exports = value instanceof Promise ? await value : value
    await this.mocks?.runPendingFactories(waiter)
    return exports
  }

  /**
   * Fetches the static graph of the module, if the loader does not have it.
   * `original` loads the module also if a mock replaces it.
   */
  async load(url: string, importer: string | undefined, original = false): Promise<ImportTarget> {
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
      const replaced = original ? undefined : this.mocks?.getReplaced(url, importer ?? url)
      if (replaced) {
        return replaced
      }
      const resolvingModules = this.options.tracking?.resolvingModules()
      resolvingModules?.add(url)
      try {
        resolved = await this.graph.load(url, importer, key, original, this.client)
      } finally {
        resolvingModules?.delete(url)
      }
    }
    this.use(resolved, importer ?? url)
    await this.loadMissing()
    return resolved
  }

  /**
   * Loads the modules that the server deferred, but the code or a mock can read them.
   */
  async loadMissing(): Promise<void> {
    for (;;) {
      if (this.loadingMissing) {
        await this.loadingMissing
        continue
      }
      const missing = this.selection.takeMissing()
      const deferred = this.selection.takeDeferred().filter((record) => !this.complete.has(record))
      const automocked = this.getIncompleteAutomocks()
      if (!missing.length && !deferred.length && !automocked.length) {
        return
      }
      this.loadingMissing = this.loadImports(this.selection, missing)
        .then(() => this.completeModules(deferred))
        .then(() => this.completeAutomocks(automocked))
        .finally(() => (this.loadingMissing = undefined))
    }
  }

  private getIncompleteAutomocks(): string[] {
    const ids: string[] = []
    for (const id of this.mocks?.getAutomocked() ?? []) {
      const record = this.graph.get(id)
      if (
        record ? this.isEntered(record) && !this.complete.has(record) : this.graph.isDeferred(id)
      ) {
        ids.push(id)
      }
    }
    return ids
  }

  // an automock reads every export of the module, but the module runs only at the read
  private async completeAutomocks(ids: string[]): Promise<void> {
    for (const id of ids) {
      const edges = this.graph.getDeferredImports(id)
      if (edges.length) {
        await this.loadImports(
          undefined,
          edges.map(([record, index]) => [record, index, null]),
        )
      }
      const record = this.graph.get(id)
      if (record) {
        await this.completeModule(record)
      }
    }
  }

  private async completeModules(records: ModuleRecord[]): Promise<void> {
    for (const record of records) {
      await this.completeModule(record)
    }
  }

  // loads the modules of every export, but does not select them to run
  private async completeModule(record: ModuleRecord): Promise<void> {
    if (this.complete.has(record)) {
      return
    }
    const selection = new ModuleSelection(this.graph, (record) => this.isEntered(record))
    selection.root(record)
    const completed = new Set([record])
    for (;;) {
      const missing = selection.takeMissing()
      if (missing.length) {
        await this.loadImports(selection, missing)
        continue
      }
      const deferred = selection.takeDeferred().filter((record) => !completed.has(record))
      if (!deferred.length) {
        break
      }
      for (const record of deferred) {
        completed.add(record)
        selection.root(record)
      }
    }
    for (const record of completed) {
      this.complete.add(record)
    }
  }

  private async loadImports(
    selection: ModuleSelection | undefined,
    missing: MissingImport[],
  ): Promise<void> {
    const requests = new Map<string, DeferredRequest>()
    for (const [record, index, name] of missing) {
      const target = record.targets[index]
      if (!isDeferred(target)) {
        continue
      }
      const request = requests.get(target.deferred)
      if (!request) {
        requests.set(target.deferred, {
          id: target.deferred,
          url: target.url,
          importer: record.path,
          names: name === null ? null : [name],
        })
      } else if (name === null) {
        request.names = null
      } else {
        request.names?.push(name)
      }
    }
    if (requests.size) {
      await this.graph.loadDeferred(Array.from(requests.values()), this.client)
    }
    for (const [record, index] of missing) {
      this.enter(record.targets[index], record.path)
      if (!this.checksLinksLater) {
        this.checkTarget(record, index)
        this.checkNames(record, index)
      }
    }
    selection?.resume(missing)
  }

  // adds the records that the target imports, the modules of other loaders
  // and their mocks do not change how the modules of this loader run
  private enter(target: ImportTarget, importer: string): void {
    const stack: ModuleRecord[] = []
    const add = (target: ImportTarget, importer: string) => {
      if (isReplaced(target)) {
        const original = this.mocks?.getOriginal(target, importer)
        if (original === undefined) {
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
    this.checksLinksLater ||= added.some((record) => record.hoistedMocks)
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
    this.mocks?.enter(added)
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
        this.checkTarget(record, index)
      }
    }
    for (const record of linkOrder) {
      for (let index = 0; index < record.imports.length; index++) {
        this.checkNames(record, index)
      }
    }
  }

  private checkTarget(record: ModuleRecord, index: number): void {
    const target = record.targets[index]
    const specifier = record.imports[index][0]
    if (isError(target) && !this.mocks?.isMocked(target, specifier)) {
      throw toModuleNotFoundError(target.error, specifier, record.path)
    }
  }

  private checkNames(record: ModuleRecord, index: number): void {
    const [specifier, , names] = record.imports[index]
    const source = record.targets[index]
    if (
      !names ||
      !(source instanceof ModuleRecord) ||
      !hasKnownNames(source) ||
      this.mocks?.isMocked(source, specifier)
    ) {
      return
    }
    const isMocked = (target: ModuleRecord, specifier: string) =>
      !!this.mocks?.isMocked(target, specifier)
    for (const name of names) {
      const problem = findExportProblem(source, name)
      if (!problem) {
        const circular = findCircularReexport(record, index, name, isMocked)
        if (circular) {
          throw this.createLinkError(
            circular.record,
            circular.index,
            circular.record.imports[circular.index][0],
            circular.name,
            'circular',
          )
        }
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

  // `importIndex` is the index of the import in the module, `imported` is the name
  // in its line, `null` for `export *`
  private createLinkError(
    record: ModuleRecord,
    importIndex: number | undefined,
    specifier: string,
    name: string,
    problem: LinkProblem,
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
    return createLinkError(removeImportAttributes(specifier), name, problem, location)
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
  getScope(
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
      instance.record.topLevelAwait,
      () => this.finish(instance),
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

    if (record.async) {
      const pending = canWait ? this.getPendingCycle(instance, importer) : undefined
      if (pending) {
        return pending.then(() => this.request(record, importer, mode, eager, evaluator))
      }
      instance.cycleRoot ??=
        importer && this.graph.isSameCycle(record, importer.record)
          ? (importer.cycleRoot ?? importer)
          : instance
    }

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
          !this.mocks?.isWaitingForFactory(instance)
          ? instance.promise
          : instance.exports
    }

    const run = eager || !this.isLazy(record)
    if (run && record.async) {
      if (canWait) {
        return this.evaluateAsync(instance, importer)
      }
      // a lazy module runs synchronously after the async modules of its walk
      if (
        (!record.lazy || !instance.walked || instance.walkPromise) &&
        !this.isReady(record, instance.scope)
      ) {
        throw new SyncRequestError(createTopLevelAwaitMessage(record.id))
      }
      return this.evaluate(instance, importer)
    }
    if (this.mocks?.ordersImports(record)) {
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

  // like ES modules, a module outside of an async cycle waits for the whole cycle
  private getPendingCycle(
    instance: ModuleInstance,
    importer: ModuleInstance | undefined,
  ): Promise<unknown> | undefined {
    const root = instance.cycleRoot
    if (!root || root === instance) {
      return undefined
    }
    const pending = root.status === 'evaluating' ? root.promise : root.walkPromise
    if (
      !pending ||
      isAncestor(root, importer) ||
      this.mocks?.isWaitingForFactory(root) ||
      (importer && this.graph.isSameCycle(instance.record, importer.record))
    ) {
      return undefined
    }
    return pending
  }

  private requestImport(instance: ModuleInstance, index: number, mode: RequestMode): any {
    const record = instance.record
    const target = record.targets[index]
    const specifier = record.imports[index][0]
    if (this.isMissing(target) && !this.mocks?.isMocked(target, specifier)) {
      return this.createMissingNamespace(instance, index)
    }
    return record.defer?.has(index)
      ? this.requestDeferred(instance, specifier, target, mode)
      : this.requestDependency(instance, specifier, target, mode)
  }

  /**
   * The namespace of `import defer`. The module runs when the code reads an export, but a read
   * cannot wait, so the modules with top-level `await` in its graph run with the import.
   * A module with a mock is not deferred.
   */
  private requestDeferred(
    importer: ModuleInstance,
    specifier: string,
    target: ImportTarget,
    mode: RequestMode,
  ): any {
    if (this.mocks?.isMocked(target, specifier)) {
      return this.requestDependency(importer, specifier, target, mode)
    }
    if (isExternal(target)) {
      const namespace = this.getDeferredExternal(target, importer)
      const pending = mode === 'static' ? undefined : this.externals.importAsync(target, importer)
      return pending ? pending.then(() => namespace) : namespace
    }
    if (!(target instanceof ModuleRecord)) {
      return this.requestDependency(importer, specifier, target, mode)
    }
    const instance = this.getInstance(target, importer.evaluator, this.getScope(importer, mode))
    instance.node.importers.add(importer.node.id)
    importer.node.imports.add(instance.node.id)
    this.options.tracking?.dependencies()?.add(instance.node.id)
    const namespace = this.getDeferredNamespace(instance, importer)
    if (mode === 'static' || !target.async) {
      return namespace
    }
    const pending = this.requestInTurn(this.getAsyncRequests(instance, importer))
    return pending ? pending.then(() => namespace) : namespace
  }

  getDeferredImport(importer: ModuleInstance, index: number): unknown {
    return this.requestImport(importer, index, 'static')
  }

  private getDeferredNamespace(
    instance: ModuleInstance,
    importer: ModuleInstance,
  ): Record<string, any> {
    const record = instance.record
    const nodeMode = record.commonjs && importer.record.nodeMode
    const namespaces = (instance.deferredNamespaces ??= new Map())
    let namespace = namespaces.get(nodeMode)
    if (!namespace) {
      namespace = createDeferredNamespace(
        hasKnownNames(record) ? getNames(record) : undefined,
        () => {
          this.evaluateDeferred(instance)
          return this.interopCommonJs(record, importer, instance.exports)
        },
      )
      namespaces.set(nodeMode, namespace)
    }
    return namespace
  }

  private getDeferredExternal(
    target: LoaderExternal,
    importer: ModuleInstance,
  ): Record<string, any> {
    const key = `${target.externalize}\0${importer.record.nodeMode}`
    let namespace = this.deferredExternals.get(key)
    if (!namespace) {
      namespace = createDeferredNamespace(undefined, () =>
        withoutRestart(() => this.externals.load(target, importer)),
      )
      this.deferredExternals.set(key, namespace)
    }
    return namespace
  }

  private evaluateDeferred(instance: ModuleInstance): void {
    if (instance.status === 'evaluated') {
      return
    }
    if (instance.status === 'failed') {
      throw instance.error
    }
    if (!this.isReady(instance.record, instance.scope)) {
      throw new instance.evaluator.TypeError(
        `Cannot read the deferred namespace of "${instance.record.path}", ` +
          `because the module or one of its imports is still running.`,
      )
    }
    this.evaluateAtRead(instance)
  }

  // like ReadyForSyncExecution of ECMA-262: no module of the graph runs or has to wait
  private isReady(root: ModuleRecord, scope: Map<ModuleRecord, ModuleInstance>): boolean {
    const visited = new Set([root])
    for (const record of visited) {
      const instance = scope.get(record)
      if (instance?.status === 'evaluated' || instance?.status === 'failed') {
        if (instance.cycleRoot?.status === 'evaluating') {
          return false
        }
        continue
      }
      if (instance?.status === 'evaluating' || record.topLevelAwait) {
        return false
      }
      this.getImportedRecords(record).forEach((imported) => visited.add(imported))
    }
    return true
  }

  // like GatherAsynchronousTransitiveDependencies of ECMA-262, also for the externals
  // that `require` cannot load
  private getAsyncRequests(root: ModuleInstance, importer: ModuleInstance): (() => any)[] {
    const requests: (() => any)[] = []
    const visited = new Set<ModuleRecord>()
    const visit = (record: ModuleRecord) => {
      if (!record.async || visited.has(record)) {
        return
      }
      visited.add(record)
      const instance = root.scope.get(record)
      if (instance?.status === 'failed') {
        return
      }
      if (record.topLevelAwait || (instance && instance.status !== 'linked')) {
        requests.push(() => this.request(record, importer, 'walk', true, undefined))
        return
      }
      const owner = this.getImportInstance(record, root)
      record.targets.forEach((target, index) => {
        if (this.mocks?.isMocked(target, record.imports[index][0])) {
          return
        }
        if (isExternal(target)) {
          requests.push(() => this.externals.importAsync(target, owner))
        } else if (target instanceof ModuleRecord && this.isEntered(target)) {
          visit(target)
        }
      })
    }
    visit(root.record)
    return requests
  }

  private getImportedRecords(record: ModuleRecord): ModuleRecord[] {
    return record.targets.filter(
      (target, index): target is ModuleRecord =>
        target instanceof ModuleRecord &&
        this.isEntered(target) &&
        !this.mocks?.isMocked(target, record.imports[index][0]),
    )
  }

  // the module is not in the graph of this loader, because no code of the graph reads it
  private isMissing(target: ImportTarget): boolean {
    return isDeferred(target) || (target instanceof ModuleRecord && !this.isEntered(target))
  }

  // a module that is imported later can need the module, then the import reads it
  private createMissingNamespace(
    instance: ModuleInstance,
    index: number,
  ): Record<string | symbol, unknown> {
    const load = (): any => {
      const target = instance.record.targets[index]
      if (this.isMissing(target)) {
        throw new Error(
          `[vitest] "${instance.record.imports[index][0]}" was not loaded, because no code reads it from ` +
            `"${instance.record.path}". This is a bug in Vitest. Please, open a new issue with reproduction.`,
        )
      }
      if (instance.record.defer?.has(index)) {
        return this.getDeferredImport(instance, index)
      }
      if (target instanceof ModuleRecord) {
        const exports = this.getImportInstance(target, instance).exports
        return this.interopCommonJs(target, instance, exports)
      }
      return this.requestDependency(instance, instance.record.imports[index][0], target, 'static')
    }
    return new Proxy<Record<string | symbol, unknown>>(Object.create(null), {
      // a promise that resolves with the namespace reads "then"
      get: (_, name) => (name === 'then' ? undefined : load()[name]),
      has: (_, name) => name in load(),
      ownKeys: () => Reflect.ownKeys(load()),
      getOwnPropertyDescriptor(_, name) {
        const descriptor = Reflect.getOwnPropertyDescriptor(load(), name)
        return descriptor && { ...descriptor, configurable: true }
      },
      defineProperty: (_, name, descriptor) => Reflect.defineProperty(load(), name, descriptor),
    })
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
      if (this.isMissing(target)) {
        continue
      }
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
    promise.catch(noop)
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

  // the same order as `requestAll`
  private requestInTurn(
    requests: (() => any)[],
    start = 0,
    pending: Promise<unknown>[] = [],
  ): Promise<unknown> | undefined {
    for (let index = start; index < requests.length; index++) {
      const waiting = this.externals.wait()
      if (waiting) {
        return waiting.then(() => this.requestInTurn(requests, index, pending))
      }
      const value = requests[index]()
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
        !this.mocks?.isWaitingForFactory(instance, true)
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
      const waiting = canWait ? this.mocks?.runFactoriesOf(instance) : undefined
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
    if (this.isMissing(target)) {
      return !!this.mocks?.isMocked(target, record.imports[index][0])
    }
    if (!(target instanceof ModuleRecord)) {
      return true
    }
    return (
      !this.isLazy(target) ||
      this.needsWalk(target) ||
      !!this.mocks?.ordersImports(target) ||
      !!this.mocks?.isMocked(target, record.imports[index][0])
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
    const mocks = this.mocks
    return mocks?.resolvePending()?.then(() => mocks.prepare())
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
    instance.started = true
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

  // a module with hoisted mocks reads Vitest before it can wait for an import
  private preloadVitest(instance: ModuleInstance): Promise<unknown> | undefined {
    const pending: Promise<unknown>[] = []
    for (const target of instance.record.targets) {
      if (isExternal(target) && this.options.getVitestExternal?.(target.externalize)) {
        const loading = this.externals.importAsync(target, instance)
        if (loading) {
          pending.push(loading)
        }
      }
    }
    return pending.length ? Promise.all(pending) : undefined
  }

  // like ES modules, the static imports of an async module start before
  // its own code, and only the async ones are awaited. A module that has nothing
  // to wait for runs now, also if a module with top-level `await` is in its cycle
  private evaluateAsync(instance: ModuleInstance, parent: ModuleInstance | undefined): any {
    instance.status = 'evaluating'
    instance.parent = parent
    let evaluation: Promise<unknown> | void
    try {
      const pending = instance.record.hoistedMocks
        ? this.preloadVitest(instance)
        : this.mocks?.ordersImports(instance.record)
          ? this.requestInOrder(instance, undefined, 'walk')
          : this.requestAll(instance, undefined, 'walk')
      const run = () =>
        this.externals.after(() => {
          // a module with hoisted mocks reads each import when it waits for it
          const waiting = instance.record.hoistedMocks
            ? undefined
            : this.mocks?.runFactoriesOf(instance)
          return waiting
            ? waiting.then(() => this.runAsyncModule(instance))
            : this.runAsyncModule(instance)
        })
      evaluation = pending ? pending.then(run) : run()
    } catch (error) {
      instance.fail(error)
      throw error
    }
    const finish = () => {
      if (instance.status !== 'evaluated') {
        this.finish(instance)
      }
      return instance.exports
    }
    if (!evaluation) {
      return finish()
    }
    const promise = evaluation.then(finish, (error) => {
      instance.fail(error)
      throw error
    })
    // the importer can stop at the error of another import, the module keeps its error
    promise.catch(noop)
    instance.promise = promise
    instance.node.promise = promise
    return promise
  }

  private runAsyncModule(instance: ModuleInstance): Promise<void> | void {
    instance.started = true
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
      // other code can read the module before the promise of its evaluation resolves
      () => this.finish(instance),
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

  toNamespace(exports: any): any {
    if (exports instanceof Promise) {
      return exports.then((exports) => this.toNamespace(exports))
    }
    const owner = getOwner(exports)
    return owner ? this.namespaces.get(owner) : exports
  }

  lockNamespace(instance: ModuleInstance): void {
    this.namespaces.lock(instance)
  }

  private createContext(instance: ModuleInstance): LoaderContext {
    const importDynamic = (specifier: unknown, options: unknown, defer: boolean) => {
      return instance.evaluator.toImportPromise(
        this.importDynamic(instance, specifier, options, defer),
      )
    }
    return {
      import: (index, wait) => {
        const exports = this.importStatic(instance, index, wait)
        // named imports read the exports without the namespace
        return instance.record.namespaces?.has(index) ? this.toNamespace(exports) : exports
      },
      dynamicImport: Object.assign(
        (specifier: unknown, options?: unknown) => importDynamic(specifier, options, false),
        {
          defer: (specifier: unknown, options?: unknown) => importDynamic(specifier, options, true),
        },
      ),
      exports: instance.exports,
      exportAll: (index, wait) => this.exportAllFrom(instance, index, wait),
      defineExports: (...definitions) => instance.defineExports(definitions),
      meta: createImportMeta(cleanUrl(instance.record.path), instance.evaluator.env),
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
      const waiting = this.mocks?.runFactoriesOf(instance)
      return waiting ? waiting.then(() => exports) : exports
    })
  }

  private async importDynamic(
    instance: ModuleInstance,
    rawSpecifier: unknown,
    options: unknown,
    defer: boolean,
  ): Promise<any> {
    const specifier = String(rawSpecifier)
    checkImportOptions(options, instance.evaluator.TypeError)
    await this.mocks?.resolvePending()
    const record = instance.record
    // a static import of the module has the same specifier
    const index = findImport(record, specifier)
    let target = index === undefined ? undefined : record.targets[index]
    if (isDeferred(target)) {
      target = await this.load(target.url, record.path)
    } else if (target === undefined) {
      const url = specifier[0] === '.' ? resolve(dirname(record.url), specifier) : specifier
      target = await this.load(url, record.path)
      ;(record.dynamicImports ??= new Map()).set(specifier, target)
    } else if (target instanceof ModuleRecord) {
      await this.completeModule(target)
    }
    await this.mocks?.prepare()
    const loaded = target
    const exports = await this.afterPendingFactories(
      this.externals.after(() =>
        defer
          ? this.requestDeferred(instance, specifier, loaded, 'dynamic')
          : this.requestDependency(instance, specifier, loaded, 'dynamic'),
      ),
      instance,
    )
    return this.toNamespace(exports)
  }

  private requestDependency(
    importer: ModuleInstance | undefined,
    specifier: string,
    target: ImportTarget,
    mode: RequestMode,
    evaluator?: LoaderEvaluator,
  ): any {
    const mocked = this.mocks ? this.mocks.request(importer, specifier, target, mode) : NOT_MOCKED
    if (mocked !== NOT_MOCKED) {
      return mocked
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

  requestOriginal(
    importer: ModuleInstance | undefined,
    target: ImportTarget,
    mode: RequestMode,
    eager: boolean = mode === 'root',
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
      if (!this.mocks) {
        throw new Error(
          `[vitest] "${target.url}" has a mock, but this module runner has no mocker.`,
        )
      }
      return this.mocks.requestReplaced(importer, target, mode, eager, evaluator)
    }
    if (isDeferred(target)) {
      throw new Error(`[vitest] "${target.url}" was not loaded.`)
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
