import type { ManualMockedModule, MockedModule } from '@vitest/mocker'
import type { EvaluatedModuleNode, EvaluatedModules, ModuleRunnerContext } from 'vite/module-runner'
import type { ResolveFunctionResult, VitestFetchResult } from '../../types/general'
import type {
  LinkedDependency,
  LinkedExternal,
  LinkedMockedModule,
  LinkedMockPath,
  LinkedModule,
  LinkedModuleError,
  LinkedModuleGraph,
  LinkedProvider,
  LinkRequest,
} from '../../types/linker'
import type { VitestLinkedMocker } from './linkedMocker'
import type { VitestModuleEvaluator } from './moduleEvaluator'
import type { CreateImportMeta } from './moduleRunner'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { AutomockedModule, RedirectedModule } from '@vitest/mocker'
import { cleanUrl, noop } from '@vitest/utils/helpers'
import { dirname, extname, resolve } from 'pathe'
import {
  ssrDynamicImportKey,
  ssrExportAllKey,
  ssrImportKey,
  ssrImportMetaKey,
  ssrModuleExportsKey,
} from 'vite/module-runner'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../utils/modules'
import { splitSourceMap, withInlineSourceMap } from '../../utils/moduleSourceMap'
import { normalizeModuleId } from './bareModuleMocker'
import { isPrimitive } from './moduleEvaluator'
import { toModuleNotFoundError } from './utils'

interface LinkRecord {
  module: LinkedModule
  dependencies: Map<string, LinkedDependency>
  // the static graph has a module with top-level `await` or an external that loads with `import()`
  async: boolean
  // like a deferred import, a module without top-level `await` can stay lazy
  // after the async modules of its graph run
  lazy: boolean
  // a lazy module that imports modules with side effects
  walk: boolean
  dynamicImports?: Map<string, LinkedDependency>
  knownNames?: boolean
  names?: string[]
  source?: { code: string; sourceMap: string | undefined }
}

interface LinkState {
  record: LinkRecord
  node: EvaluatedModuleNode
  // the evaluator of the runner that requested the module first
  evaluator: LinkedEvaluator
  exports: Record<string, any>
  status: 'linked' | 'evaluating' | 'evaluated' | 'failed'
  error?: unknown
  promise?: Promise<Record<string, any>>
  walked: boolean
  walking?: boolean
  // the async modules of the walk did not finish yet
  walkPromise?: Promise<Record<string, any>>
  // the module that requested the evaluation, it finds cycles of async modules
  parent?: LinkState
}

export type FetchModuleGraph = (
  url: string,
  importer: string | undefined,
  options: LinkRequest,
) => Promise<LinkedModuleGraph>

// `static`: a module reads the import synchronously
// `walk`: the imports of a module run before it, a pending factory can be awaited
// `dynamic`: `import()`, `root`: an evaluated module for `runner.import()`
type RequestMode = 'static' | 'walk' | 'dynamic' | 'root'

type LinkedEvaluator = Pick<VitestModuleEvaluator, 'runLinkedModule' | 'runInlinedModule'>

type LinkedMocks = Pick<
  VitestLinkedMocker,
  | 'addFactoryWaiter'
  | 'findMock'
  | 'findMockRedirect'
  | 'getMockExports'
  | 'getMockPath'
  | 'getRegisteredMocks'
  | 'hasRegisteredMocks'
  | 'isExternalPath'
  | 'isInFactory'
  | 'isResolvingMock'
  | 'isWaitingForFactory'
  | 'isWalkWaitingForFactory'
  | 'mockObject'
  | 'resolveFactory'
  | 'resolveId'
  | 'resolvePendingMocks'
>

interface ModuleLinkerOptions {
  // the modules that the server sent, other linkers of the worker can share them
  records: LinkRecords
  // runs the modules of runners that give no evaluator, and loads the externals
  evaluator: LinkedEvaluator &
    Pick<
      VitestModuleEvaluator,
      'requireExternalModule' | 'runExternalModule' | 'canRequireExternalModule'
    >
  evaluatedModules: EvaluatedModules
  createImportMeta: CreateImportMeta
  fetchModuleGraph: FetchModuleGraph
  inlineSourceMap?: () => boolean
  mocks?: LinkedMocks
  getVitestExternal?: (id: string) => LinkedExternal | null
  // the modules that are loading, and the modules that the current test file uses
  tracking?: {
    resolvingModules: () => Set<string>
    dependencies: () => Set<string> | undefined
  }
  getResolvedId?: (id: string, importer?: string) => ResolveFunctionResult | null | undefined
}

const { readFileSync } = fs
const placeholders = new WeakSet<() => unknown>()
const WASM_RE = /\.wasm(?:$|\?)/

/**
 * The modules that the server sent to the linkers of one Vite environment.
 * The server keeps a session for them, so it sends every module once.
 */
export class LinkRecords {
  readonly records: Map<string, LinkRecord> = new Map()
  readonly files: Map<string, LinkRecord> = new Map()
  readonly links: Map<string, LinkedDependency> = new Map()
  // the modules that import a dependency, by the id and the url that a mock can have
  readonly importersOf: Map<string, LinkRecord[]> = new Map()
  private pendingLinks = new Map<string, Promise<LinkedDependency>>()
  private session = randomUUID()
  // the responses that are in the graph, the next request sends them to the server
  private acks: number[] = []

  constructor(private closeModuleGraph?: (session: string) => void) {}

  close(): void {
    this.closeModuleGraph?.(this.session)
  }

  fetch(
    url: string,
    importer: string | undefined,
    key: string,
    original: boolean,
    options: Pick<ModuleLinkerOptions, 'fetchModuleGraph' | 'evaluator'>,
  ): Promise<LinkedDependency> {
    const pendingKey = original ? `${key}\0original` : key
    let pending = this.pendingLinks.get(pendingKey)
    if (!pending) {
      pending = this.fetchLink(url, importer, key, original, options).finally(() =>
        this.pendingLinks.delete(pendingKey),
      )
      this.pendingLinks.set(pendingKey, pending)
    }
    return pending
  }

  private async fetchLink(
    url: string,
    importer: string | undefined,
    key: string,
    original: boolean,
    options: Pick<ModuleLinkerOptions, 'fetchModuleGraph' | 'evaluator'>,
  ): Promise<LinkedDependency> {
    try {
      const graph = await options.fetchModuleGraph(url, importer, {
        session: this.session,
        acks: this.acks.splice(0),
        original,
      })
      this.insert(graph.modules, (id) => options.evaluator.canRequireExternalModule(id))
      this.acks.push(graph.response)
      this.links.set(key, graph.root)
      return graph.root
    } catch (error) {
      throw toModuleNotFoundError(error, url, importer)
    }
  }

  // the imports of known modules are known, so the flags of new modules
  // only depend on new modules and on the final flags of known modules
  private insert(modules: LinkedModule[], canRequire: (id: string) => boolean): void {
    const added: LinkRecord[] = []
    for (const module of modules) {
      if (this.records.has(module.id)) {
        continue
      }
      const record: LinkRecord = {
        module,
        dependencies: new Map(module.imports),
        async:
          module.topLevelAwait ||
          module.imports.some(([, dependency]) => hasAsyncExternal(dependency, canRequire)),
        lazy: false,
        walk: false,
      }
      this.records.set(module.id, record)
      this.links.set(module.url, module.id)
      if (module.file) {
        this.files.set(module.file, record)
      }
      added.push(record)
    }
    for (const record of added) {
      for (const [specifier, dependency] of record.module.imports) {
        for (const key of this.getMockKeys(dependency, specifier)) {
          if (key === undefined) {
            continue
          }
          const importers = this.importersOf.get(key)
          if (importers) {
            importers.push(record)
          } else {
            this.importersOf.set(key, [record])
          }
        }
      }
    }

    this.propagate(added, 'async')
    for (const record of added) {
      record.lazy =
        !record.module.topLevelAwait &&
        !record.module.eager &&
        this.hasKnownNames(record, new Set())
    }
    for (const record of added) {
      record.walk = this.someDependency(record, (dependency) => !dependency.lazy, true)
    }
    this.propagate(added, 'walk')
  }

  // an importer gets the flag of any of its imports
  private propagate(records: LinkRecord[], flag: 'async' | 'walk'): void {
    const importers = new Map<LinkRecord, LinkRecord[]>()
    for (const record of records) {
      for (const dependency of record.dependencies.values()) {
        const source = typeof dependency === 'string' ? this.records.get(dependency) : undefined
        if (source) {
          let list = importers.get(source)
          if (!list) {
            list = []
            importers.set(source, list)
          }
          list.push(record)
        }
      }
    }
    const queue = Array.from(importers.keys()).filter((source) => source[flag])
    while (queue.length) {
      for (const importer of importers.get(queue.pop()!) ?? []) {
        if (!importer[flag]) {
          importer[flag] = true
          queue.push(importer)
        }
      }
    }
  }

  // the id and the url of the dependency in the mock registry
  getMockKeys(
    dependency: LinkedDependency,
    specifier: string,
  ): [id: string, url: string | undefined] {
    if (typeof dependency === 'string') {
      return [dependency, this.records.get(dependency)?.module.url]
    }
    if ('mocked' in dependency) {
      return [dependency.mocked, dependency.url]
    }
    const id = 'error' in dependency ? specifier : dependency.externalize
    return [normalizeModuleId(id), isBuiltin(id) ? toBuiltin(id) : id]
  }

  getResolvedMock(importer: string, rawId: string): LinkedMockPath | null | undefined {
    const mocks = (this.records.get(importer) ?? this.files.get(importer))?.module.mocks
    return mocks && Object.hasOwn(mocks, rawId) ? mocks[rawId] : undefined
  }

  private someDependency(
    record: LinkRecord,
    predicate: (record: LinkRecord) => boolean,
    notInlined = false,
  ): boolean {
    for (const dependency of record.dependencies.values()) {
      if (typeof dependency !== 'string') {
        if (notInlined) {
          return true
        }
        continue
      }
      const dependencyRecord = this.records.get(dependency)
      if (dependencyRecord && predicate(dependencyRecord)) {
        return true
      }
    }
    return false
  }

  // the names of `export *` are known without evaluation if every source is
  // an inlined module with known names
  hasKnownNames(record: LinkRecord, visiting: Set<LinkRecord>): boolean {
    if (record.knownNames !== undefined) {
      return record.knownNames
    }
    const exports = record.module.exports
    if (!exports) {
      return (record.knownNames = false)
    }
    if (visiting.has(record)) {
      return false
    }
    visiting.add(record)
    let known = true
    for (const specifier of exports.star) {
      const dependency = record.dependencies.get(specifier)
      const source = typeof dependency === 'string' ? this.records.get(dependency) : undefined
      if (!source || !this.hasKnownNames(source, visiting)) {
        known = false
        break
      }
    }
    visiting.delete(record)
    return (record.knownNames = known)
  }

  getNames(record: LinkRecord): string[] {
    if (record.names) {
      return record.names
    }
    const exports = record.module.exports!
    const names = new Set(exports.names)
    for (const specifier of exports.star) {
      const source = this.records.get(String(record.dependencies.get(specifier)))!
      for (const name of this.getNames(source)) {
        if (name !== 'default') {
          names.add(name)
        }
      }
    }
    return (record.names = Array.from(names))
  }
}

/**
 * Loads the static import graph of a module in one request and evaluates it
 * synchronously, a module without side effects runs when its exports are read.
 */
export class ModuleLinker {
  private shared: LinkRecords
  private states = new Map<string, LinkState>()
  private externals = new Map<string, any>()
  // `require` throws for a file that Node loads for one of these
  private externalImports = new Set<Promise<unknown>>()
  private providerNamespaces = new WeakMap<LinkedExternal, Record<string, unknown>>()
  // the records that the modules of this linker can import
  private entered = new Set<LinkRecord>()
  // a module that a mock replaces is in the static graph, the imports run in order before the module
  private mocked = new Set<LinkRecord>()
  // the `__mocks__` files that redirect mocks load
  private redirects = new Map<string, LinkedDependency>()
  // modules that a static mock replaced, with the original once it is needed
  private replaced = new Map<string, { dependency: LinkedMockedModule; importer: string }>()
  private originals = new Map<string, LinkedDependency>()
  private linkingOriginals = new Map<string, Promise<LinkedDependency>>()
  private staticMockTargets = new Set<string>()
  // a factory that runs before a module reads it throws at the read
  private factoryErrors = new WeakMap<MockedModule, unknown>()

  constructor(private options: ModuleLinkerOptions) {
    this.shared = options.records
  }

  // the modules that run for the first time get the evaluator of the runner
  async import(url: string, evaluator: LinkedEvaluator = this.options.evaluator): Promise<any> {
    await this.resolveMocks()
    const root = await this.link(url, undefined)
    await this.prepareMocks()
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestDependency(undefined, url, root, 'root', evaluator)),
      undefined,
    )
  }

  private async link(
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
    let linked = this.shared.links.get(key)
    if (linked === undefined || (original && isMockedDependency(linked))) {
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
        linked = await this.shared.fetch(url, importer, key, original, this.options)
      } finally {
        resolvingModules?.delete(url)
      }
    }
    this.enter(linked, importer ?? url)
    return linked
  }

  // adds the records that the dependency imports, the modules of other linkers
  // and their mocks do not change how the modules of this linker run
  private enter(dependency: LinkedDependency, importer: string): void {
    const stack: LinkRecord[] = []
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
    const added: LinkRecord[] = []
    while (stack.length) {
      const record = stack.pop()!
      added.push(record)
      const name = record.module.file || record.module.id
      for (const next of record.dependencies.values()) {
        add(next, name)
      }
    }
    this.markStaticMockImporters(added)
  }

  // the modules that a static `vi.mock` of the graph replaces: their importers can wait for a factory
  private markStaticMockImporters(added: LinkRecord[]): void {
    for (const record of added) {
      for (const [specifier, resolved] of Object.entries(record.module.mocks ?? {})) {
        this.staticMockTargets.add(normalizeModuleId(resolved?.id ?? specifier))
        this.staticMockTargets.add(resolved?.url ?? specifier)
      }
    }
    if (!this.staticMockTargets.size) {
      return
    }
    const queue: LinkRecord[] = []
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

  private getState(record: LinkRecord, evaluator: LinkedEvaluator): LinkState {
    const id = record.module.id
    const current = this.states.get(id)
    // `vi.resetModules` and the module invalidation remove the exports of the node
    if (current && current.node.exports === current.exports) {
      return current
    }
    const node = this.options.evaluatedModules.ensureModule(id, record.module.url)
    const exports: Record<string, any> = Object.create(null)
    Object.defineProperty(exports, Symbol.toStringTag, {
      value: 'Module',
      enumerable: false,
      configurable: false,
    })
    node.exports = exports
    node.evaluated = false
    node.promise = undefined
    const state: LinkState = { record, node, evaluator, exports, status: 'linked', walked: false }
    if (record.lazy) {
      this.definePlaceholders(state)
    }
    this.states.set(id, state)
    return state
  }

  // the evaluation replaces every placeholder with the getter of the binding
  private definePlaceholders(state: LinkState): void {
    for (const name of this.shared.getNames(state.record)) {
      const get = (): unknown => {
        if (state.status === 'linked') {
          // a module in a cycle reads the binding before this module runs,
          // like the binding of a module that did not run yet
          if (state.walking) {
            return undefined
          }
          this.evaluate(state, undefined)
        } else if (state.status === 'failed') {
          throw state.error
        }
        const descriptor = Reflect.getOwnPropertyDescriptor(state.exports, name)
        // the binding is not defined yet in a cycle
        if (!descriptor || descriptor.get === get) {
          return undefined
        }
        return Reflect.get(state.exports, name)
      }
      placeholders.add(get)
      Object.defineProperty(state.exports, name, { enumerable: true, configurable: true, get })
    }
  }

  private removePlaceholders(state: LinkState): void {
    for (const name of this.shared.getNames(state.record)) {
      const getter = Reflect.getOwnPropertyDescriptor(state.exports, name)?.get
      if (getter && placeholders.has(getter)) {
        Reflect.deleteProperty(state.exports, name)
      }
    }
  }

  private request(
    id: string,
    importer: LinkState | undefined,
    eager: boolean,
    canWait: boolean,
    evaluator: LinkedEvaluator | undefined,
  ): any {
    const record = this.shared.records.get(id)
    if (!record) {
      throw new Error(`[vitest] Module "${id}" is not in the linked module graph.`)
    }
    const state = this.getState(record, importer?.evaluator ?? evaluator ?? this.options.evaluator)
    if (importer) {
      state.node.importers.add(importer.node.id)
      importer.node.imports.add(state.node.id)
    }
    this.options.tracking?.dependencies()?.add(state.node.id)

    switch (state.status) {
      case 'evaluated':
        return state.exports
      case 'failed':
        throw state.error
      case 'evaluating':
        // like a cycle, a factory gets the partial exports of a module that waits for it
        return canWait &&
          state.promise &&
          !isAncestor(state, importer) &&
          !this.options.mocks?.isWaitingForFactory(state.node)
          ? state.promise
          : state.exports
    }

    const run = eager || !record.lazy
    if (run && record.async) {
      if (canWait) {
        return this.evaluateAsync(state, importer)
      }
      // a lazy module runs synchronously after the async modules of its walk
      if (!record.lazy || !state.walked || state.walkPromise) {
        throw new Error(
          `[vitest] "${id}" cannot run synchronously, because it or one of its imports has top-level await.`,
        )
      }
      return this.evaluate(state, importer)
    }
    if (this.mocked.has(record)) {
      return this.prepare(state, importer, run, canWait)
    }
    if (run) {
      return this.evaluate(state, importer)
    }
    if (record.walk && !state.walked) {
      return this.walk(state, importer, canWait)
    }
    if (canWait && state.walkPromise && !isAncestor(state, importer)) {
      return state.walkPromise
    }
    return state.exports
  }

  // a lazy module runs later, but the modules with side effects or top-level
  // `await` in its graph run now, in the same order as without lazy modules
  private walk(state: LinkState, importer: LinkState | undefined, canWait: boolean): any {
    state.walked = true
    state.walking = true
    state.parent = importer
    const imports = state.record.module.imports.filter(([, dependency]) => {
      if (typeof dependency !== 'string') {
        return true
      }
      const record = this.shared.records.get(dependency)
      return !!record && (!record.lazy || record.walk)
    })
    const done = () => {
      state.walking = false
      state.parent = undefined
      state.walkPromise = undefined
    }
    let pending: Promise<unknown> | undefined
    try {
      if (canWait && state.record.async) {
        pending = this.requestAll(state, imports, 'walk')
      } else {
        for (const [specifier, dependency] of imports) {
          this.requestDependency(state, specifier, dependency, 'static')
        }
      }
    } catch (error) {
      done()
      throw error
    }
    if (!pending) {
      done()
      return state.exports
    }
    const promise = pending.then(
      () => {
        done()
        return state.exports
      },
      (error) => {
        done()
        throw error
      },
    )
    state.walkPromise = promise
    return promise
  }

  // like ES modules, an import starts before the async imports before it finish,
  // but no module runs while Node evaluates an external in `import()`
  private requestAll(
    state: LinkState,
    imports: [string, LinkedDependency][],
    mode: RequestMode,
    start = 0,
    pending: Promise<unknown>[] = [],
  ): Promise<unknown> | undefined {
    for (let index = start; index < imports.length; index++) {
      const waiting = this.waitForExternals()
      if (waiting) {
        return waiting.then(() => this.requestAll(state, imports, mode, index, pending))
      }
      const [specifier, dependency] = imports[index]
      const value = this.requestDependency(state, specifier, dependency, mode)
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
    state: LinkState,
    parent: LinkState | undefined,
    run: boolean,
    canWait: boolean,
  ): any {
    // like a cycle, a factory gets the partial exports of a module that waits for it
    if (!run && state.walked) {
      return canWait &&
        state.walkPromise &&
        !isAncestor(state, parent) &&
        !this.options.mocks?.isWalkWaitingForFactory(state.node.id)
        ? state.walkPromise
        : state.exports
    }
    state.parent = parent
    if (run) {
      state.status = 'evaluating'
    } else {
      state.walked = true
      state.walking = true
    }
    const include = run
      ? undefined
      : (specifier: string, dependency: LinkedDependency) => this.isWalked(specifier, dependency)
    const endWalk = () => {
      state.walking = false
      state.parent = undefined
      state.walkPromise = undefined
    }
    const done = () => {
      if (!run) {
        endWalk()
        return state.exports
      }
      const waiting = canWait ? this.runFactoriesOf(state) : undefined
      return waiting ? waiting.then(() => this.run(state)) : this.run(state)
    }
    const fail = (error: unknown) => {
      if (run) {
        this.fail(state, error)
      } else {
        endWalk()
      }
      throw error
    }
    let pending: Promise<void> | void
    try {
      pending = this.requestInOrder(state, include, canWait ? 'walk' : 'static')
    } catch (error) {
      return fail(error)
    }
    if (!pending) {
      const result = done()
      if (result instanceof Promise) {
        state.promise = result
        state.node.promise = result
      }
      return result
    }
    const promise = pending.then(() => this.afterExternals(done), fail)
    if (run) {
      state.promise = promise
      state.node.promise = promise
    } else {
      state.walkPromise = promise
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
      (!record.lazy ||
        record.walk ||
        this.mocked.has(record) ||
        !!this.findMock(dependency, specifier))
    )
  }

  private requestInOrder(
    state: LinkState,
    include: ((specifier: string, dependency: LinkedDependency) => boolean) | undefined,
    mode: RequestMode,
    start = 0,
  ): Promise<void> | void {
    const imports = state.record.module.imports
    for (let index = start; index < imports.length; index++) {
      const [specifier, dependency] = imports[index]
      if (include && !include(specifier, dependency)) {
        continue
      }
      const waiting = mode === 'static' ? undefined : this.waitForExternals()
      if (waiting) {
        return waiting.then(() => this.requestInOrder(state, include, mode, index))
      }
      const value = this.requestDependency(state, specifier, dependency, mode)
      const next = () => this.requestInOrder(state, include, mode, index + 1)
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

  private evaluate(state: LinkState, parent: LinkState | undefined): Record<string, any> {
    state.status = 'evaluating'
    state.parent = parent
    return this.run(state)
  }

  private run(state: LinkState): Record<string, any> {
    try {
      state.evaluator.runLinkedModule(this.createContext(state), this.getCode(state), state.node)
    } catch (error) {
      this.fail(state, error)
      throw error
    }
    this.finish(state)
    return state.exports
  }

  // like ES modules, the static imports of an async module start before
  // its own code, and only the async ones are awaited
  private evaluateAsync(state: LinkState, parent: LinkState | undefined): Promise<any> {
    state.status = 'evaluating'
    state.parent = parent
    let evaluation: Promise<unknown>
    try {
      const pending = state.record.module.hoisted
        ? undefined
        : this.mocked.has(state.record)
          ? this.requestInOrder(state, undefined, 'walk')
          : this.requestAll(state, state.record.module.imports, 'walk')
      const run = () =>
        this.afterExternals(() => {
          // a module with hoisted mocks reads each import when it waits for it
          const waiting = state.record.module.hoisted ? undefined : this.runFactoriesOf(state)
          return waiting
            ? waiting.then(() => this.runAsyncModule(state))
            : this.runAsyncModule(state)
        })
      evaluation = pending ? pending.then(run) : Promise.resolve(run())
    } catch (error) {
      evaluation = Promise.reject(error)
    }
    const promise = evaluation.then(
      () => {
        this.finish(state)
        return state.exports
      },
      (error) => {
        this.fail(state, error)
        throw error
      },
    )
    state.promise = promise
    state.node.promise = promise
    return promise
  }

  private runAsyncModule(state: LinkState): Promise<void> | void {
    const context = this.createContext(state)
    const code = this.getCode(state)
    if (state.record.module.topLevelAwait) {
      return state.evaluator.runInlinedModule(context, code, state.node)
    }
    state.evaluator.runLinkedModule(context, code, state.node)
  }

  // a lazy module that never runs is never read
  private getCode(state: LinkState): string {
    const record = state.record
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
    state.node.meta ??= toFetchResult(record.module, record.source)
    // a debugger reads the source map from the code
    return this.options.inlineSourceMap?.()
      ? withInlineSourceMap(record.source).code
      : record.source.code
  }

  private finish(state: LinkState): void {
    state.status = 'evaluated'
    state.parent = undefined
    state.node.evaluated = true
    if (state.record.lazy) {
      this.removePlaceholders(state)
    }
  }

  private fail(state: LinkState, error: unknown): void {
    state.status = 'failed'
    state.error = error
    state.parent = undefined
    state.node.evaluated = true
    // like ES modules, every later read throws the error of the evaluation
    const get = () => {
      throw error
    }
    for (const name of Object.keys(state.exports)) {
      Object.defineProperty(state.exports, name, { enumerable: true, configurable: true, get })
    }
  }

  private createContext(state: LinkState): ModuleRunnerContext {
    const module = state.record.module
    const meta = this.options.createImportMeta(cleanUrl(module.file || module.id))
    if (meta instanceof Promise) {
      throw new TypeError(
        '[vitest] "createImportMeta" must be synchronous with "experimental.lazyImports".',
      )
    }
    const exports = state.exports
    return {
      [ssrImportKey]: (
        specifier: string,
        metadata?: { importedNames?: string[]; wait?: boolean },
      ) => this.importStatic(state, specifier, metadata?.wait),
      [ssrDynamicImportKey]: (specifier: string) => this.importDynamic(state, specifier),
      [ssrModuleExportsKey]: exports,
      [ssrExportAllKey]: (source: any) => exportAll(exports, source),
      __vite_ssr_exportName__: (name: string, getter: () => unknown) =>
        Object.defineProperty(exports, name, { enumerable: true, configurable: true, get: getter }),
      [ssrImportMetaKey]: meta,
    }
  }

  // an import after `vi.mock` can wait, the module awaits it
  private importStatic(state: LinkState, specifier: string, wait = false): any {
    const dependency = state.record.dependencies.get(specifier)
    if (dependency === undefined) {
      throw new Error(
        `[vitest] "${specifier}" is not a static import of "${state.record.module.id}".`,
      )
    }
    if (!wait) {
      return this.requestDependency(state, specifier, dependency, 'static')
    }
    // like a dynamic import, a `vi.doMock` call before it applies
    const request = () =>
      this.afterExternals(() => this.requestDependency(state, specifier, dependency, 'walk'))
    const registering = this.applyPendingMocks('walk')
    const value = registering ? registering.then(request) : request()
    const imports = state.record.module.imports
    // the code of the module that a step imports runs after its last import
    if (state.parent || imports[imports.length - 1]?.[0] !== specifier) {
      return value
    }
    return Promise.resolve(value).then((exports) => {
      const waiting = this.runFactoriesOf(state)
      return waiting ? waiting.then(() => exports) : exports
    })
  }

  private async importDynamic(state: LinkState, rawSpecifier: unknown): Promise<any> {
    await this.resolveMocks()
    const specifier = String(rawSpecifier)
    const module = state.record.module
    let dependency = state.record.dependencies.get(specifier)
    if (dependency === undefined) {
      const url = specifier[0] === '.' ? resolve(dirname(module.url), specifier) : specifier
      dependency = await this.link(url, module.file || module.id)
      ;(state.record.dynamicImports ??= new Map()).set(specifier, dependency)
    }
    await this.prepareMocks()
    const linked = dependency
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestDependency(state, specifier, linked, 'dynamic')),
      state,
    )
  }

  private requestDependency(
    importer: LinkState | undefined,
    specifier: string,
    dependency: LinkedDependency,
    mode: RequestMode,
    evaluator?: LinkedEvaluator,
  ): any {
    const mock = this.findMock(dependency, specifier)
    if (mock && !this.usesOriginal(mock)) {
      return this.requestMock(mock, dependency, importer, mode)
    }
    return this.requestOriginal(importer, dependency, mode, mode === 'root', evaluator)
  }

  private requestOriginal(
    importer: LinkState | undefined,
    dependency: LinkedDependency,
    mode: RequestMode,
    eager = mode === 'root',
    evaluator?: LinkedEvaluator,
  ): any {
    if (typeof dependency === 'string') {
      return this.request(dependency, importer, eager, mode !== 'static', evaluator)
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
      return this.linkOriginal(dependency, replaced?.importer)
        .then(() => this.linkOriginals())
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
    importer: LinkState | undefined,
  ): Promise<any> | undefined {
    const providers = dependency.providers
    const externals = providers ? Object.values(providers) : [dependency]
    const pending = externals
      .filter(
        (external) =>
          isAsyncExternal(external, (id) => this.options.evaluator.canRequireExternalModule(id)) &&
          !this.externals.has(external.externalize),
      )
      .map((external) =>
        this.importExternal({ externalize: external.externalize, type: 'module' }, importer),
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
  private get mocks(): LinkedMocks {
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
  private usesOriginal(mock: MockedModule): boolean {
    if (mock.type === 'automock' || mock.type === 'autospy') {
      return false
    }
    const mocker = this.mocks
    if (mocker.isResolvingMock(mocker.getMockPath(mock.id))) {
      return true
    }
    if (this.states.get(mock.id)?.status === 'evaluating') {
      return true
    }
    if (mock.type === 'redirect') {
      const redirect = this.redirects.get(mock.redirect)
      return typeof redirect === 'string' && this.states.get(redirect)?.status === 'evaluating'
    }
    return false
  }

  private requestMock(
    mock: MockedModule,
    dependency: LinkedDependency,
    importer: LinkState | undefined,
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
      return this.linkRedirect(mock.redirect).then((linked) =>
        this.linkOriginals().then(() => this.requestOriginal(importer, linked, mode)),
      )
    }
    return this.requestAutomock(mock, dependency, importer, mode)
  }

  // the original module runs when the test reads an export of the mock,
  // unless its imports wait for a factory
  private requestAutomock(
    mock: MockedModule,
    dependency: LinkedDependency,
    importer: LinkState | undefined,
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
    const exports = createNamespace()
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
      original?.lazy &&
      !original.async &&
      !this.mocked.has(original) &&
      this.shared.hasKnownNames(original, new Set())
    ) {
      let filled = false
      for (const name of this.shared.getNames(original)) {
        Object.defineProperty(exports, name, {
          enumerable: true,
          configurable: true,
          get: () => {
            if (!filled) {
              const value = this.requestOriginal(importer, dependency, 'static', true)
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
          ? [this.linkRedirect(mock.redirect)]
          : [],
      ),
    )
    await this.linkOriginals()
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
    const marked = new Set<LinkRecord>()
    const queue: LinkRecord[] = []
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

  private async afterPendingFactories(value: any, waiter: LinkState | undefined): Promise<any> {
    const exports = value instanceof Promise ? await value : value
    await this.runPendingFactories(waiter)
    return exports
  }

  // a module that did not run yet reads its imports synchronously when it runs
  private runPendingFactories(waiter: LinkState | undefined): Promise<void> | undefined {
    const mocker = this.options.mocks
    if (!mocker?.hasRegisteredMocks() || mocker.isInFactory()) {
      return undefined
    }
    return this.runFactories(this.getPendingFactories(), waiter)
  }

  // a module reads its imports when its code runs, and the code of the
  // module that a step imports can run modules that did not run yet
  private runFactoriesOf(state: LinkState): Promise<void> | undefined {
    const mocker = this.options.mocks
    if (!mocker?.hasRegisteredMocks()) {
      return undefined
    }
    const factories = new Set<ManualMockedModule>()
    for (const [specifier, dependency] of state.record.module.imports) {
      const mock = this.findMock(dependency, specifier)
      if (mock?.type === 'manual') {
        factories.add(mock)
      }
    }
    if (!state.parent && !mocker.isInFactory()) {
      for (const mock of this.getPendingFactories()) {
        factories.add(mock)
      }
    }
    return this.runFactories(factories, state)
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
        const state = this.states.get(record.module.id)
        if (
          !state ||
          state.node.exports !== state.exports ||
          state.status === 'linked' ||
          state.status === 'evaluating'
        ) {
          return true
        }
      }
    }
    return false
  }

  private runFactories(
    factories: Iterable<ManualMockedModule>,
    waiter: LinkState | undefined,
  ): Promise<void> | undefined {
    const mocker = this.mocks
    const pending: Promise<void>[] = []
    for (const mock of factories) {
      if (mocker.getMockExports(mock) || this.factoryErrors.has(mock) || this.usesOriginal(mock)) {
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

  private linkRedirect(redirect: string): Promise<LinkedDependency> {
    return this.link(redirect, undefined).then(
      (linked) => {
        this.redirects.set(redirect, linked)
        return linked
      },
      (error) => {
        const linked = { error }
        this.redirects.set(redirect, linked)
        return linked
      },
    )
  }

  private addReplaced(dependency: LinkedMockedModule, importer: string): void {
    if (!this.originals.has(dependency.mocked) && !this.linkingOriginals.has(dependency.mocked)) {
      this.replaced.set(dependency.mocked, { dependency, importer })
    }
  }

  // a replaced module is loaded when no factory or `__mocks__` file replaces it anymore,
  // and the graph of the original can import modules that the mocks of other files replaced
  private async linkOriginals(): Promise<void> {
    for (;;) {
      const pending = Array.from(this.linkingOriginals.values())
      for (const { dependency, importer } of this.replaced.values()) {
        // a static `vi.mock` of the graph registers it when its module runs,
        // the walk links the original if a `vi.unmock` removes the mock
        if (
          this.staticMockTargets.has(dependency.mocked) ||
          this.staticMockTargets.has(dependency.url)
        ) {
          continue
        }
        const mock = this.findMock(dependency, dependency.url)
        if (mock?.type !== 'manual' && mock?.type !== 'redirect') {
          pending.push(this.linkOriginal(dependency, importer))
        }
      }
      if (!pending.length) {
        return
      }
      await Promise.all(pending)
    }
  }

  private linkOriginal(
    dependency: LinkedMockedModule,
    importer: string | undefined,
  ): Promise<LinkedDependency> {
    const linking = this.linkingOriginals.get(dependency.mocked)
    if (linking) {
      return linking
    }
    this.replaced.delete(dependency.mocked)
    const save = (original: LinkedDependency) => {
      this.linkingOriginals.delete(dependency.mocked)
      this.originals.set(dependency.mocked, original)
      return original
    }
    const promise = this.link(dependency.url, importer, true).then(save, (error) => save({ error }))
    this.linkingOriginals.set(dependency.mocked, promise)
    return promise
  }

  async importActual(rawId: string, importer: string): Promise<any> {
    const dependency = await this.linkMocked(rawId, importer)
    return this.afterPendingFactories(
      this.afterExternals(() => this.requestOriginal(undefined, dependency, 'dynamic')),
      undefined,
    )
  }

  async importMock(rawId: string, importer: string): Promise<any> {
    const dependency = await this.linkMocked(rawId, importer)
    return this.afterPendingFactories(
      this.afterExternals(() => this.loadMock(rawId, dependency, 'dynamic')),
      undefined,
    )
  }

  requireActual(rawId: string, importer: string): any {
    const dependency = this.resolveLinked(rawId, importer, 'vi.requireActual', 'vi.importActual')
    return this.requestOriginal(undefined, dependency, 'static')
  }

  requireMock(rawId: string, importer: string): any {
    const dependency = this.resolveLinked(rawId, importer, 'vi.requireMock', 'vi.importMock')
    return this.loadMock(rawId, dependency, 'static')
  }

  private async linkMocked(rawId: string, importer: string): Promise<LinkedDependency> {
    await this.resolveMocks()
    // a factory usually loads the path of its own `vi.mock` call
    const resolved = this.getResolvedMock(importer, rawId)
    const url =
      resolved === undefined
        ? (await this.mocks.resolveId(rawId, importer)).url
        : (resolved?.url ?? rawId)
    const dependency = await this.link(url, importer, true)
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

  // the module must be loaded already, so the path is found without the server
  private resolveLinked(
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
      const linked =
        this.loadedHere(resolved.id) ??
        this.loadedHere(this.shared.links.get(resolved.url)) ??
        this.originals.get(resolved.id) ??
        this.replaced.get(resolved.id)?.dependency ??
        (this.externals.has(id) ? { externalize: id, type: 'module' as const } : undefined)
      if (linked !== undefined) {
        return linked
      }
    }
    const record = this.shared.files.get(importer)
    const linked = record && this.findImport(record, rawId)
    if (linked !== undefined) {
      return linked
    }
    throw new Error(
      `[vitest] "${api}" cannot find "${rawId}" imported from "${importer}". ` +
        `It works only with modules that are already loaded, use "${asyncApi}" instead.`,
    )
  }

  private findImport(record: LinkRecord, rawId: string): LinkedDependency | undefined {
    const importer = record.module.file || record.module.id
    if (rawId[0] !== '.' && rawId[0] !== '/') {
      return (
        record.dependencies.get(rawId) ??
        this.loadedHere(this.shared.links.get(`${importer}\0${rawId}`))
      )
    }
    const url = rawId[0] === '.' ? resolve(dirname(record.module.url), rawId) : rawId
    const linked = this.loadedHere(this.shared.links.get(url))
    if (linked !== undefined) {
      return linked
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

  // the modules that only other linkers loaded are not loaded here
  private loadedHere(dependency: LinkedDependency | undefined): LinkedDependency | undefined {
    if (typeof dependency !== 'string') {
      return dependency
    }
    const record = this.shared.records.get(dependency)
    return record && this.entered.has(record) ? dependency : undefined
  }

  private createAsyncFactoryError(mock: MockedModule, importer: LinkState | undefined): Error {
    const module = importer ? importer.record.module.file || importer.record.module.id : undefined
    return new Error(
      `[vitest] The factory of "${mock.raw}" returns a promise that did not resolve before ` +
        `${module ? `"${module}"` : 'the module'} read it. Import the module again after the mock is added, ` +
        `or return the exports from the factory without a promise.`,
    )
  }

  private createReplacedError(url: string, importer: LinkState | undefined): Error {
    const module = importer ? importer.record.module.file || importer.record.module.id : undefined
    return new Error(
      `[vitest] "${url}" was not loaded, because a mock replaced it when ` +
        `${module ? `"${module}"` : 'the module'} was imported. Import the module again after the mock changes.`,
    )
  }

  private loadDependency(
    dependency: LinkedExternal | LinkedModuleError,
    importer: LinkState | undefined,
  ): any {
    if ('error' in dependency) {
      throw this.toImportError(dependency, importer)
    }
    if (dependency.providers) {
      return this.getProviderNamespace(dependency, dependency.providers)
    }
    return this.requireExternal(dependency.externalize)
  }

  private requireExternal(externalize: string): any {
    const cached = this.externals.get(externalize)
    if (cached !== undefined) {
      return cached
    }
    const vitest = this.options.getVitestExternal?.(externalize)
    const namespace = this.options.evaluator.requireExternalModule(
      vitest?.externalize ?? externalize,
    )
    this.externals.set(externalize, namespace)
    return namespace
  }

  // a package without side effects runs only the files of the names that are read
  private getProviderNamespace(
    dependency: LinkedExternal,
    providers: Record<string, LinkedProvider>,
  ): Record<string, unknown> {
    let namespace = this.providerNamespaces.get(dependency)
    if (!namespace) {
      const created: Record<string, unknown> = Object.create(null)
      namespace = created
      Object.defineProperty(namespace, Symbol.toStringTag, { value: 'Module' })
      for (const [name, provider] of Object.entries(providers)) {
        Object.defineProperty(namespace, name, {
          enumerable: true,
          configurable: true,
          get: () => {
            const exports = this.requireExternal(provider.externalize)
            return provider.name === '*' ? exports : exports[provider.name]
          },
        })
      }
      this.providerNamespaces.set(dependency, namespace)
    }
    return namespace
  }

  private async importExternal(
    dependency: LinkedExternal | LinkedModuleError,
    importer?: LinkState,
  ): Promise<any> {
    if ('error' in dependency) {
      throw this.toImportError(dependency, importer)
    }
    const cached = this.externals.get(dependency.externalize)
    if (cached !== undefined) {
      return cached
    }
    const vitest = this.options.getVitestExternal?.(dependency.externalize)
    const loading = this.options.evaluator.runExternalModule(
      vitest?.externalize ?? dependency.externalize,
    )
    this.externalImports.add(loading)
    try {
      const namespace = await loading
      this.externals.set(dependency.externalize, namespace)
      return namespace
    } finally {
      this.externalImports.delete(loading)
    }
  }

  private toImportError(dependency: LinkedModuleError, importer: LinkState | undefined): unknown {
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

// `require` cannot load these externals, the importer waits for `import()`
function isAsyncExternal(
  external: LinkedExternal | LinkedProvider,
  canRequire: (id: string) => boolean,
): boolean {
  if (
    external.topLevelAwait ||
    WASM_RE.test(external.externalize) ||
    external.externalize.startsWith('data:') ||
    ('type' in external && external.type === 'network')
  ) {
    return true
  }
  return !canRequire(external.externalize)
}

function hasAsyncExternal(
  dependency: LinkedDependency,
  canRequire: (id: string) => boolean,
): boolean {
  if (typeof dependency !== 'object' || !('externalize' in dependency)) {
    return false
  }
  return dependency.providers
    ? Object.values(dependency.providers).some((provider) => isAsyncExternal(provider, canRequire))
    : isAsyncExternal(dependency, canRequire)
}

function isAncestor(state: LinkState, importer: LinkState | undefined): boolean {
  for (let current = importer; current; current = current.parent) {
    if (current === state) {
      return true
    }
  }
  return false
}

function isMockedDependency(
  dependency: LinkedDependency | undefined,
): dependency is LinkedMockedModule {
  return typeof dependency === 'object' && 'mocked' in dependency
}

function createNamespace(): Record<string, any> {
  const namespace: Record<string, any> = Object.create(null)
  Object.defineProperty(namespace, Symbol.toStringTag, {
    value: 'Module',
    configurable: true,
    writable: true,
  })
  return namespace
}

function removeExtension(path: string): string {
  const extension = extname(path)
  return extension ? path.slice(0, -extension.length) : path
}

function exportAll(exports: Record<string, any>, source: any): void {
  if (
    exports === source ||
    isPrimitive(source) ||
    Array.isArray(source) ||
    source instanceof Promise
  ) {
    return
  }
  for (const key in source) {
    if (key === 'default' || key === '__esModule') {
      continue
    }
    const getter = Reflect.getOwnPropertyDescriptor(exports, key)?.get
    if (key in exports && !(getter && placeholders.has(getter))) {
      continue
    }
    try {
      Object.defineProperty(exports, key, {
        enumerable: true,
        configurable: true,
        get: () => source[key],
      })
    } catch {}
  }
}

function toFetchResult(
  module: LinkedModule,
  source: { code: string; sourceMap: string | undefined },
): Extract<VitestFetchResult, { code: string }> {
  return {
    code: source.code,
    file: module.file,
    id: module.id,
    url: module.url,
    invalidate: false,
    sourceMap: source.sourceMap,
    moduleType: module.moduleType,
  }
}
