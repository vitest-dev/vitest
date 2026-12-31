import type { ManualMockedModule, MockedModule, MockerRegistry } from '@vitest/mocker'
import type { EvaluatedModules } from 'vite/module-runner'
import type { ResolveFunctionResult } from '../../../types/general'
import type { MockFactory, MockOptions } from '../../../types/mocker'
import type { LoaderExternal, LoaderMockPath, LoaderReplaced } from '../../../types/moduleLoader'
import type { BareModuleMockerOptions } from '../bareModuleMocker'
import type { LoaderEvaluator } from './evaluator'
import type { ModuleInstance } from './instance'
import type { ModuleLoader } from './loader'
import type { ImportTarget } from './record'
import type { LoaderMocks, RequestMode } from './types'
import { isAbsolute } from 'node:path'
import vm from 'node:vm'
import { AutomockedModule, RedirectedModule } from '@vitest/mocker'
import { cleanUrl, noop } from '@vitest/utils/helpers'
import { dirname, extname, resolve } from 'pathe'
import { distDir } from '../../../paths'
import { isBuiltin } from '../../../utils/modules'
import { BareModuleMocker, normalizeModuleId } from '../bareModuleMocker'
import { getNames, hasKnownNames } from './exports'
import { MockFactories } from './factories'
import { createModuleNamespace } from './namespace'
import { getSpyTarget } from './namespaces'
import { findImport, isDeferred, isExternal, ModuleRecord } from './record'
import {
  getImportAttributes,
  NOT_MOCKED,
  removeExtension,
  SyncRequestError,
  withoutRestart,
} from './utils'

const spyModulePath = resolve(distDir, 'spy.js')

export interface LoaderMockerOptions extends BareModuleMockerOptions {
  context?: vm.Context
  evaluatedModules: EvaluatedModules
  getVitestExternal?: (id: string) => LoaderExternal | null
  // the result of an earlier `resolveId` call with the same arguments
  getResolvedId?: (id: string, importer?: string) => ResolveFunctionResult | null | undefined
}

/**
 * The mocker of the module loader. It decides what an import of a mocked module gets,
 * and it loads the modules that the mocks need: `__mocks__` files and original modules.
 * A factory that returns an object runs synchronously.
 */
export class LoaderMocker extends BareModuleMocker implements LoaderMocks {
  // the runners that share this mocker share the modules
  public loader!: ModuleLoader

  private factories: MockFactories
  private filterPublicKeys: (symbol | string)[]
  private registryVersion = 0
  private mockedKeys = new Set<string>()
  private mockedKeysRegistry: MockerRegistry | undefined
  private mockedKeysVersion = -1
  // the modules whose imports run in order before them, because an import
  // of their static graph can wait for a factory
  private ordered = new Set<ModuleRecord>()
  // the `__mocks__` files that redirect mocks load
  private redirects = new Map<string, ImportTarget>()
  // modules that a static mock replaced, with the original once it is needed
  private replaced = new Map<string, { target: LoaderReplaced; importer: string }>()
  private originals = new Map<string, ImportTarget>()
  private loadingOriginals = new Map<string, Promise<ImportTarget>>()
  private staticMockTargets = new Set<string>()
  private staticMockIds = new Set<string>()
  // a factory that runs before a module reads it throws at the read
  private factoryErrors = new WeakMap<MockedModule, unknown>()

  constructor(protected options: LoaderMockerOptions) {
    super(options)
    if (options.context) {
      this.primitives = vm.runInContext(
        '({ Object, Error, Function, RegExp, Symbol, Array, Map })',
        options.context,
      )
    }
    const Symbol = this.primitives.Symbol
    this.filterPublicKeys = [
      '__esModule',
      Symbol.asyncIterator,
      Symbol.hasInstance,
      Symbol.isConcatSpreadable,
      Symbol.iterator,
      Symbol.match,
      Symbol.matchAll,
      Symbol.replace,
      Symbol.search,
      Symbol.split,
      Symbol.species,
      Symbol.toPrimitive,
      Symbol.toStringTag,
      Symbol.unscopables,
    ]
    this.factories = new MockFactories({
      evaluatedModules: options.evaluatedModules,
      getMockPath: (id) => this.getMockPath(id),
      createExports: (exports, mock) => this.createMockExports(exports, mock),
    })
  }

  public async initializeSpyModule(): Promise<void> {
    this.spyModule ??= await this.loader.import(spyModulePath)
  }

  protected override invalidateModuleById(id: string): void {
    this.factories.invalidate(id)
    for (const record of this.loader?.graph.getAttributeVariants(id) ?? []) {
      this.factories.invalidate(record.id)
    }
  }

  public override mockPath(...args: Parameters<BareModuleMocker['mockPath']>): void {
    super.mockPath(...args)
    this.registryVersion++
  }

  public override unmockPath(id: string): void {
    super.unmockPath(id)
    this.registryVersion++
  }

  public override reset(): void {
    super.reset()
    this.registryVersion++
  }

  public override queueMock(
    id: string,
    importer: string,
    factoryOrOptions?: MockFactory | MockOptions,
  ): void {
    super.queueMock(id, importer, factoryOrOptions)
    this.registerResolvedMocks()
  }

  public override queueUnmock(id: string, importer: string): void {
    super.queueUnmock(id, importer)
    this.registerResolvedMocks()
  }

  // the server resolved the paths of static calls, so they apply before the next import
  private registerResolvedMocks(): void {
    const pending = BareModuleMocker.pendingIds
    if (this.registeringMocks || !this.loader) {
      return
    }
    const graph = this.loader.graph
    const paths = pending.map((mock) => graph.getResolvedMock(mock.importer, mock.id))
    if (paths.includes(undefined)) {
      return
    }
    const mocks = pending.splice(0)
    mocks.forEach((mock, index) => {
      const { id, url, external } = this.toMockPath(mock.id, paths[index])
      if (mock.action === 'unmock') {
        this.unmockPath(id)
      } else {
        this.mockPath(mock.id, id, url, external, mock.type, mock.factory)
      }
    })
  }

  // like `resolveId` with the result of the server
  private toMockPath(
    rawId: string,
    resolved: LoaderMockPath | null | undefined,
  ): { id: string; url: string; external: string | null } {
    if (!resolved) {
      const id = normalizeModuleId(rawId)
      return { id, url: rawId, external: id }
    }
    const external = this.isExternalPath(resolved.file) ? normalizeModuleId(rawId) : null
    return { id: normalizeModuleId(resolved.id), url: resolved.url, external }
  }

  private isExternalPath(path: string): boolean {
    return !isAbsolute(path) || this.isModuleDirectory(path)
  }

  // the ids and urls of the mocks, the loader asks for every import
  private getMockedKeys(): Set<string> {
    const registry = this.getMockerRegistry()
    if (registry !== this.mockedKeysRegistry || this.registryVersion !== this.mockedKeysVersion) {
      this.mockedKeysRegistry = registry
      this.mockedKeysVersion = this.registryVersion
      this.mockedKeys = new Set(this.getRegisteredMocks().flatMap((mock) => [mock.id, mock.url]))
    }
    return this.mockedKeys
  }

  private hasRegisteredMocks(): boolean {
    return this.getMockedKeys().size > 0
  }

  private getRegisteredMocks(): MockedModule[] {
    const registry = this.getMockerRegistry()
    return Array.from(registry.keys()).flatMap((url) => this.getMock(undefined, url) ?? [])
  }

  private findMock(id: string | undefined, url: string | undefined): MockedModule | undefined {
    const keys = this.getMockedKeys()
    if (
      (id === undefined || !keys.has(id)) &&
      (url === undefined || !keys.has(url)) &&
      !id?.startsWith('//')
    ) {
      return undefined
    }
    return this.getMock(id, url)
  }

  // the registry keeps the url of a removed mock, only the id is removed
  private getMock(id: string | undefined, url: string | undefined): MockedModule | undefined {
    const mock = id === undefined ? undefined : this.getDependencyMock(id)
    if (mock || url === undefined) {
      return mock
    }
    const byUrl = this.getDependencyMockByUrl(url)
    return byUrl && this.getDependencyMock(byUrl.id) === byUrl ? byUrl : undefined
  }

  private findMockOf(target: ImportTarget, specifier: string): MockedModule | undefined {
    if (!this.hasRegisteredMocks()) {
      return undefined
    }
    return this.findMock(...this.loader.graph.getMockKeys(target, specifier))
  }

  public isMocked(target: ImportTarget, specifier: string): boolean {
    return !!this.findMockOf(target, specifier)
  }

  // a static `vi.mock` call registers its mock after the graph loads
  public *getAutomocked(): Iterable<string> {
    yield* this.staticMockIds
    if (this.hasRegisteredMocks()) {
      for (const mock of this.getRegisteredMocks()) {
        if (mock.type === 'automock' || mock.type === 'autospy') {
          yield mock.id
        }
      }
    }
  }

  public ordersImports(record: ModuleRecord): boolean {
    return this.ordered.has(record)
  }

  public resolvePending(): Promise<void> | undefined {
    if (BareModuleMocker.pendingIds.length || this.registeringMocks) {
      return this.resolveMocks()
    }
  }

  /**
   * Like the module runner, a module that a factory or a `__mocks__` file replaces is not fetched.
   */
  public getReplaced(url: string, importer: string): LoaderReplaced | undefined {
    const mock = this.findMock(normalizeModuleId(url), url)
    if (mock?.type !== 'manual' && mock?.type !== 'redirect') {
      return undefined
    }
    const target: LoaderReplaced = { mocked: mock.id, url }
    this.addReplaced(target, importer)
    return target
  }

  // the original of a replaced module if it is loaded, else the module stays replaced
  public getOriginal(target: LoaderReplaced, importer: string): ImportTarget | undefined {
    const original = this.originals.get(target.mocked)
    if (original === undefined) {
      this.addReplaced(target, importer)
    }
    return original
  }

  /**
   * The modules that a static `vi.mock` of the new records replaces: their importers
   * can wait for a factory.
   */
  public enter(added: ModuleRecord[]): void {
    for (const record of added) {
      for (const [specifier, resolved] of Object.entries(record.mocks ?? {})) {
        this.staticMockTargets.add(normalizeModuleId(resolved?.id ?? specifier))
        if (resolved) {
          this.staticMockIds.add(resolved.id)
        }
        this.staticMockTargets.add(resolved?.url ?? specifier)
      }
    }
    if (!this.staticMockTargets.size) {
      return
    }
    const queue: ModuleRecord[] = []
    const mark = (key: string) => {
      for (const record of this.loader.graph.importersOf(key)) {
        if (this.loader.isEntered(record) && !this.ordered.has(record)) {
          this.ordered.add(record)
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
   * What an import gets if a mock replaces its module, `NOT_MOCKED` if it gets the module.
   */
  public request(
    importer: ModuleInstance | undefined,
    specifier: string,
    target: ImportTarget,
    mode: RequestMode,
  ): unknown {
    const mock = this.findMockOf(target, specifier)
    if (!mock || this.usesOriginal(mock, this.loader.getScope(importer, mode))) {
      return NOT_MOCKED
    }
    return this.requestMock(mock, target, importer, mode)
  }

  // a factory imports the module that it mocks, or the original
  // module (or its `__mocks__` file) imports itself in a cycle
  private usesOriginal(mock: MockedModule, scope: Map<ModuleRecord, ModuleInstance>): boolean {
    if (mock.type === 'automock' || mock.type === 'autospy') {
      return false
    }
    if (this.factories.isResolving(mock)) {
      return true
    }
    const original = this.loader.graph.get(mock.id)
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
      const exports = this.factories.resolve(mock)
      if (exports instanceof Promise) {
        if (mode === 'static') {
          exports.catch(() => {})
          throw this.createAsyncFactoryError(mock, importer)
        }
        for (let current = importer; current; current = current.parent) {
          this.factories.addWaiter(mock, current.node.id)
        }
      }
      return exports
    }
    if (mock.type === 'redirect') {
      const path = getRedirectPath(mock, target)
      const redirect = this.redirects.get(path)
      if (redirect !== undefined) {
        return this.loader.requestOriginal(importer, redirect, mode)
      }
      if (mode === 'static') {
        throw this.createReplacedError(mock.redirect, importer)
      }
      return this.loadRedirect(path).then((loaded) =>
        this.loadOriginals().then(() => this.loader.requestOriginal(importer, loaded, mode)),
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
    // a file that is imported with attributes has other exports
    const mocked = target instanceof ModuleRecord && getImportAttributes(target.url) ? target : mock
    const node = this.options.evaluatedModules.ensureModule(
      this.getMockPath(mocked.id),
      this.getMockPath(mocked.url),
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
      this.mockObject(original, exports, type)
      return exports
    }
    const original = target instanceof ModuleRecord ? target : undefined
    if (
      original &&
      this.loader.isLazy(original) &&
      !original.async &&
      !this.ordered.has(original) &&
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
                this.loader.requestOriginal(importer, target, 'static', true),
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
      const value = this.loader.requestOriginal(importer, target, mode, true)
      return value instanceof Promise ? value.then(fill, reset) : fill(value)
    } catch (error) {
      return reset(error)
    }
  }

  /**
   * An import of a module that a static mock replaced, the server did not send the module.
   * The original is loaded when no factory and no `__mocks__` file replaces it anymore.
   */
  public requestReplaced(
    importer: ModuleInstance | undefined,
    target: LoaderReplaced,
    mode: RequestMode,
    eager: boolean,
    evaluator: LoaderEvaluator | undefined,
  ): any {
    const original = this.originals.get(target.mocked)
    if (original !== undefined) {
      return this.loader.requestOriginal(importer, original, mode, eager, evaluator)
    }
    if (mode === 'static') {
      throw this.createReplacedError(target.url, importer)
    }
    const replaced = this.replaced.get(target.mocked)
    return this.loadOriginal(target, replaced?.importer)
      .then(() => this.loadOriginals())
      .then(() => this.loader.requestOriginal(importer, target, mode, eager, evaluator))
  }

  /**
   * Before the graph runs: loads the `__mocks__` files and the originals of the
   * replaced modules, and marks the modules that wait for a factory.
   */
  public async prepare(): Promise<void> {
    const mocks = this.hasRegisteredMocks() ? this.getRegisteredMocks() : []
    await Promise.all(
      mocks.flatMap((mock) => {
        if (mock.type !== 'redirect') {
          return []
        }
        const variants = this.loader.graph.getAttributeVariants(mock.id)
        const paths = new Set([
          mock.redirect,
          ...variants.map((record) => getRedirectPath(mock, record)),
        ])
        return Array.from(paths)
          .filter((path) => !this.redirects.has(path))
          .map((path) => this.loadRedirect(path))
      }),
    )
    await this.loadOriginals()
    await this.loader.loadMissing()
    const factories = mocks.filter(
      (mock) => mock.type === 'manual' && !this.factories.getExports(mock),
    )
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
        for (const record of this.loader.graph.importersOf(key)) {
          if (this.loader.isEntered(record) && !marked.has(record)) {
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
      this.ordered.add(record)
      markImporters(record.id, record.url)
      for (const mock of redirected.get(record.id) ?? []) {
        markImporters(mock.id, mock.url)
      }
    }
  }

  // a module that did not run yet reads its imports synchronously when it runs
  public runPendingFactories(waiter: ModuleInstance | undefined): Promise<void> | undefined {
    if (!this.hasRegisteredMocks() || this.factories.isRunning()) {
      return undefined
    }
    return this.runFactories(this.getPendingFactories(), waiter)
  }

  // a module reads its imports when its code runs, and the code of the
  // module that a step imports can run modules that did not run yet
  public runFactoriesOf(instance: ModuleInstance): Promise<void> | undefined {
    if (!this.hasRegisteredMocks()) {
      return undefined
    }
    const factories = new Set<ManualMockedModule>()
    const { imports, targets } = instance.record
    for (let index = 0; index < imports.length; index++) {
      const mock = this.findMockOf(targets[index], imports[index][0])
      if (mock?.type === 'manual') {
        factories.add(mock)
      }
    }
    if (!instance.parent && !this.factories.isRunning()) {
      for (const mock of this.getPendingFactories()) {
        factories.add(mock)
      }
    }
    return this.runFactories(factories, instance)
  }

  private getPendingFactories(): ManualMockedModule[] {
    return this.getRegisteredMocks().filter(
      (mock): mock is ManualMockedModule =>
        mock.type === 'manual' && !this.factories.getExports(mock) && this.hasImporterToRun(mock),
    )
  }

  private hasImporterToRun(mock: MockedModule): boolean {
    for (const key of [mock.id, mock.url]) {
      for (const record of this.loader.graph.importersOf(key)) {
        if (!this.loader.isEntered(record)) {
          continue
        }
        const instance = this.loader.getCurrentInstance(record)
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
    const pending: Promise<void>[] = []
    const scope = this.loader.getScope(waiter, 'static')
    for (const mock of factories) {
      if (
        this.factories.getExports(mock) ||
        this.factoryErrors.has(mock) ||
        this.usesOriginal(mock, scope)
      ) {
        continue
      }
      let exports: unknown
      try {
        exports = this.factories.resolve(mock)
      } catch (error) {
        this.factoryErrors.set(mock, error)
        continue
      }
      if (exports instanceof Promise) {
        for (let current = waiter; current; current = current.parent) {
          this.factories.addWaiter(mock, current.node.id)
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

  /**
   * The module is evaluating (or its walk runs) and waits for a factory that runs in the
   * current async context. Like in a cycle, the factory gets the partial exports of the module.
   */
  public isWaitingForFactory(instance: ModuleInstance, walk = false): boolean {
    if (!walk && (!instance.node.promise || instance.node.evaluated)) {
      return false
    }
    return this.factories.isWaiting(instance.node.id)
  }

  private loadRedirect(redirect: string): Promise<ImportTarget> {
    return this.loader.load(redirect, undefined).then(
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
        const mock = this.findMockOf(target, target.url)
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
    const loading = this.loadingOriginals.get(target.mocked)
    if (loading) {
      return loading
    }
    this.replaced.delete(target.mocked)
    const save = (original: ImportTarget) => {
      this.loadingOriginals.delete(target.mocked)
      this.originals.set(target.mocked, original)
      return original
    }
    const promise = this.loader
      .load(target.url, importer, true)
      .then(save, (error) => save({ error }))
    this.loadingOriginals.set(target.mocked, promise)
    return promise
  }

  private async afterPendingFactories(value: any): Promise<any> {
    const exports = await value
    await this.runPendingFactories(undefined)
    return exports
  }

  public override async importActual<T>(rawId: string, importer: string): Promise<T> {
    const target = await this.loadMocked(rawId, importer)
    const actual = await this.afterPendingFactories(
      this.loader.externals.after(() => this.loader.requestOriginal(undefined, target, 'dynamic')),
    )
    return this.loader.toNamespace(actual)
  }

  public override async importMock(rawId: string, importer: string): Promise<any> {
    const target = await this.loadMocked(rawId, importer)
    return this.afterPendingFactories(
      this.loader.externals.after(() => this.loadMock(rawId, target, 'dynamic')),
    )
  }

  // `vi.spyOn` changes the exports behind a namespace
  public getSpyTarget(object: object): object {
    return getSpyTarget(object)
  }

  public requireActual<T>(rawId: string, importer: string): T {
    const target =
      this.enterRequired(importer, rawId, 'requireActual') ??
      this.resolveInGraph(rawId, importer, 'vi.requireActual', 'vi.importActual')
    return this.loader.toNamespace(
      withoutRestart(() => this.loader.requestOriginal(undefined, target, 'static')),
    )
  }

  public requireMock(rawId: string, importer: string): any {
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
    const target = this.loader.graph.getRequired(importer, rawId, method)
    if (target !== undefined) {
      this.loader.use(target, importer)
    }
    return target
  }

  private async loadMocked(rawId: string, importer: string): Promise<ImportTarget> {
    await this.resolvePending()
    // a factory usually loads the path of its own `vi.mock` call
    const resolved = this.loader.graph.getResolvedMock(importer, rawId)
    const url =
      resolved === undefined
        ? (await this.resolveId(rawId, importer)).url
        : (resolved?.url ?? rawId)
    const target = await this.loader.load(url, importer, true)
    await this.prepare()
    return target
  }

  // like `vi.importMock`, a module without a registered mock gets its `__mocks__` file or a new automock
  private loadMock(rawId: string, target: ImportTarget, mode: RequestMode): any {
    let mock = this.findMockOf(target, rawId)
    if (!mock) {
      const record = target instanceof ModuleRecord ? target : undefined
      const id = normalizeModuleId(
        record ? record.id : isExternal(target) ? target.externalize : rawId,
      )
      const external = record && !this.isExternalPath(record.path) ? null : rawId
      const redirect = this.findMockRedirect(id, external, rawId)
      mock = redirect
        ? new RedirectedModule(rawId, id, rawId, redirect)
        : new AutomockedModule(rawId, id, rawId)
    }
    if (mock.type !== 'automock' && mock.type !== 'autospy') {
      return this.requestMock(mock, target, undefined, mode)
    }
    const type = mock.type
    const create = (original: Record<string, any>) => this.mockObject(original, type)
    const original = this.loader.requestOriginal(undefined, target, mode, true)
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
    const { graph, externals } = this.loader
    const resolved =
      this.options.getResolvedId?.(rawId, importer) ?? graph.getResolvedMock(importer, rawId)
    if (resolved) {
      const id = normalizeModuleId(resolved.id)
      const loaded =
        this.loadedHere(graph.get(resolved.id)) ??
        this.loadedHere(graph.getTarget(resolved.url)) ??
        this.originals.get(resolved.id) ??
        this.replaced.get(resolved.id)?.target ??
        (externals.has(id) ? { externalize: id, type: 'module' as const } : undefined)
      if (loaded !== undefined) {
        return loaded
      }
    }
    const record = graph.getImporter(importer)
    const loaded = record && this.findLoaded(record, rawId)
    if (loaded !== undefined) {
      return loaded
    }
    throw new SyncRequestError(
      `[vitest] "${rawId}" is not in the module graph of the test file, so "${api}" in "${importer}" ` +
        `cannot return it. Use "${asyncApi}" instead.`,
    )
  }

  // what an import of the module with the same path loads
  private findLoaded(record: ModuleRecord, rawId: string): ImportTarget | undefined {
    const graph = this.loader.graph
    if (rawId[0] !== '.' && rawId[0] !== '/') {
      const index = findImport(record, rawId)
      return index === undefined
        ? this.loadedHere(graph.getTarget(`${record.path}\0${rawId}`))
        : this.loadedHere(record.targets[index])
    }
    const url = rawId[0] === '.' ? resolve(dirname(record.url), rawId) : rawId
    const loaded = this.loadedHere(graph.getTarget(url))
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
    if (isDeferred(target) || (target instanceof ModuleRecord && !this.loader.isEntered(target))) {
      return undefined
    }
    return target
  }

  private createMockExports(exports: any, mock: ManualMockedModule): any {
    return new Proxy(exports, {
      get: (target, prop) => {
        const val = target[prop]

        // 'then' can exist on non-Promise objects, need nested instanceof check for logic to work
        if (prop === 'then') {
          if (target instanceof Promise) {
            return target.then.bind(target)
          }
        } else if (!(prop in target)) {
          if (this.filterPublicKeys.includes(prop)) {
            return undefined
          }
          throw this.createError(
            `[vitest] No "${String(prop)}" export is defined on the "${mock.raw}" mock. ` +
              'Did you forget to return it from "vi.mock"?' +
              '\nIf you need to partially mock a module, you can use "importOriginal" helper inside:\n',
            `vi.mock(import("${mock.raw}"), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    // your mocked methods
  }
})`,
          )
        }

        return val
      },
    })
  }

  private createAsyncFactoryError(mock: MockedModule, importer: ModuleInstance | undefined): Error {
    const module = importer?.record.path
    return new Error(
      `[vitest] The factory of "${mock.raw}" returns a promise that did not resolve before ` +
        `${module ? `"${module}"` : 'the module'} read it. Import the module again after the mock is added, ` +
        `or return the exports from the factory without a promise.`,
    )
  }

  private createReplacedError(url: string, importer: ModuleInstance | undefined): Error {
    const module = importer?.record.path
    return new SyncRequestError(
      `[vitest] "${url}" is not in the module graph of the test file, because a mock replaced it when ` +
        `${module ? `"${module}"` : 'the module'} was imported. Import the module again after the mock changes.`,
    )
  }
}

// the file in `__mocks__` is loaded with the attributes of the import that it replaces
function getRedirectPath(mock: RedirectedModule, target: ImportTarget): string {
  const attributes = target instanceof ModuleRecord ? getImportAttributes(target.url) : undefined
  return attributes && extname(mock.redirect) === extname(mock.id)
    ? `${mock.redirect}?${attributes}`
    : mock.redirect
}
