import type { StaticMockCall } from '@vitest/mocker/node'
import type { DevEnvironment, FetchResult, TransformResult } from 'vite'
import type { FetchCachedFileSystemResult } from '../../types/general'
import type {
  FetchModuleGraphOptions,
  LoaderDeferred,
  LoaderExternal,
  LoaderGraph,
  LoaderImport,
  LoaderMockPath,
  LoaderModule,
  LoaderProvider,
  LoaderTarget,
  LoaderUses,
} from '../../types/moduleLoader'
import type { ReplacedModules } from '../environments/staticMocks'
import type { ModuleSideEffectsResolver } from './sideEffects'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { cleanUrl } from '@vitest/utils/helpers'
import { lookupPackageScopeType } from '@vitest/utils/resolver'
import { dirname, extname, normalize } from 'pathe'
import { distDir } from '../../paths'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../utils/modules'
import { splitSourceMap } from '../../utils/moduleSourceMap'
import { normalizeResolvedIdToUrl } from '../environments/normalizeUrl'
import { getStaticMocks } from '../environments/staticMocks'
import { getTransformResultSource } from '../environments/transformService'
import { findExternalProviders, getExternalModuleType } from './externals'

type Fetch = (
  url: string,
  importer: string | undefined,
) => Promise<FetchResult | FetchCachedFileSystemResult>

type FetchedModule = Extract<FetchResult, { code: string }> | FetchCachedFileSystemResult

const VITEST_SPECIFIER_RE = /^@?vitest(?:\/|$)/
const normalizedDistDir = normalize(distDir)

export interface ModuleGraphSessionOptions {
  fetch: Fetch
  // the modules that the static mocks of the setup files and of the test file replace
  getReplacedModules?: (testFile: string) => Promise<ReplacedModules | undefined>
  // without it, every module of the static graph runs
  lazyImports?: {
    hasSideEffects: ModuleSideEffectsResolver
    // without it, every module of the static graph is transformed
    isExternalized?: (id: string) => Promise<boolean>
  }
  // the sessions of one project share the prepared modules
  shared?: SharedModules
}

interface PreparedModule {
  id: string
  path: string
  transformResult: TransformResult | null | undefined
  module: LoaderModule
  // `module` as JSON, if every session can use it
  json: string | undefined
  // the names that the code reads from each import, `null` for the namespace
  reads: Map<number, Set<string> | null>
}

/**
 * The modules that the server prepared for the module loaders of a project. Each module is
 * prepared once, and the workers read the code of all modules from one file.
 */
export class SharedModules {
  readonly prepared: Map<string, PreparedModule> = new Map()
  readonly preparing: Map<string, Promise<PreparedModule>> = new Map()
  // the last fetch of each module
  readonly results: Map<string, FetchedModule> = new Map()
  // the number of each module, the imports of other modules use it
  private ordinals = new Map<string, number>()
  readonly ids: string[] = []
  hasDeferred = false
  codeFile: string | undefined
  private size = 0
  private chunks: Buffer[] = []
  private files = 0

  // without a path, the modules have their code
  constructor(private codePath?: string) {
    this.codeFile = codePath
  }

  getOrdinal(id: string): number {
    let ordinal = this.ordinals.get(id)
    if (ordinal === undefined) {
      ordinal = this.ids.length
      this.ordinals.set(id, ordinal)
      this.ids.push(id)
    }
    return ordinal
  }

  addCode(code: string, sourceMap: string | undefined): [number, number, number] {
    const codeBuffer = Buffer.from(code)
    const mapBuffer = Buffer.from(sourceMap ?? '')
    const start = this.size
    this.chunks.push(codeBuffer, mapBuffer)
    this.size += codeBuffer.length + mapBuffer.length
    return [start, codeBuffer.length, mapBuffer.length]
  }

  /**
   * Starts a new file if most of the code in the file is from the previous versions of modules.
   * No worker can use the file when this runs.
   */
  async removeOldCode(): Promise<void> {
    let used = 0
    for (const { module } of this.prepared.values()) {
      used += module.position ? module.position[1] + module.position[2] : 0
    }
    if (!this.codeFile || this.size <= used * 2) {
      return
    }
    const file = this.codeFile
    this.codeFile = `${this.codePath}-${++this.files}`
    this.size = 0
    this.chunks = []
    this.prepared.clear()
    await rm(file, { force: true }).catch(() => {})
  }

  // before a worker gets the positions
  flush(): void {
    if (!this.codeFile || !this.chunks.length) {
      return
    }
    mkdirSync(dirname(this.codeFile), { recursive: true })
    appendFileSync(this.codeFile, Buffer.concat(this.chunks.splice(0)))
  }
}

/**
 * The module graph of one module loader. The server sends each module once
 * and does not send the modules that the module loader has.
 */
export class ModuleGraphSession {
  private known = new Set<string>()
  // the modules of each response, until the module loader adds them to its graph
  private responses = new Map<number, string[]>()
  private lastResponse = 0
  private shared: SharedModules

  constructor(
    private environment: DevEnvironment,
    private options: ModuleGraphSessionOptions,
  ) {
    this.shared = options.shared ?? new SharedModules()
  }

  private acknowledge(acks: number[]): void {
    for (const ack of acks) {
      for (const id of this.responses.get(ack) ?? []) {
        this.known.add(id)
      }
      this.responses.delete(ack)
    }
  }

  // what an import loads, the module of a number is in `shared.results`
  private async resolve(
    specifier: string,
    importer: string | undefined,
    names?: string[] | null,
    replaced?: ReplacedModules,
  ): Promise<LoaderTarget> {
    const external = getWorkerExternal(specifier)
    if (external) {
      return external
    }
    const mocked = replaced?.urls.get(specifier)
    if (mocked) {
      return { mocked, url: specifier }
    }
    const { environment, shared } = this
    const node =
      specifier[0] === '/' ? environment.moduleGraph.urlToModuleMap.get(specifier) : undefined
    if (node?.id && node.transformResult && shared.results.has(node.id)) {
      return replaced?.ids.has(node.id)
        ? { mocked: node.id, url: node.url }
        : shared.getOrdinal(node.id)
    }
    const result = await this.options.fetch(specifier, importer)
    if ('externalize' in result) {
      // the server reports every external as an ES module, the module loader needs the type of Node
      const type =
        result.type === 'module' ? await getExternalModuleType(result.externalize) : result.type
      const external: LoaderExternal = { externalize: result.externalize, type }
      const providers =
        this.options.lazyImports && names?.length && type === 'module'
          ? await findExternalProviders(environment, result.externalize, names)
          : undefined
      if (providers) {
        const loaderProviders: Record<string, LoaderProvider> = {}
        for (const [name, provider] of Object.entries(providers)) {
          loaderProviders[name] = { externalize: provider.file, name: provider.name }
        }
        external.providers = loaderProviders
      }
      return external
    }
    if (!('id' in result)) {
      throw new Error(`[vitest] "${specifier}" was not fetched from the server.`)
    }
    if (replaced?.ids.has(result.id)) {
      return { mocked: result.id, url: result.url }
    }
    shared.results.set(result.id, result)
    return shared.getOrdinal(result.id)
  }

  // like a bundler, a module without side effects is not transformed if no code reads it
  private async defer(specifier: string): Promise<LoaderDeferred | undefined> {
    const { hasSideEffects, isExternalized } = this.options.lazyImports ?? {}
    if (!hasSideEffects || !isExternalized || specifier[0] !== '/') {
      return undefined
    }
    const node = this.environment.moduleGraph.urlToModuleMap.get(specifier)
    if (
      !node?.id ||
      hasSideEffects(this.environment, node.id, node.file, true) ||
      (await isExternalized(node.id))
    ) {
      return undefined
    }
    this.shared.hasDeferred = true
    return { deferred: node.id, url: node.url }
  }

  private getPrepared(id: string): PreparedModule | undefined {
    const prepared = this.shared.prepared.get(id)
    const node = this.environment.moduleGraph.getModuleById(id)
    return prepared && node?.transformResult === prepared.transformResult ? prepared : undefined
  }

  private prepare(
    id: string,
    replaced: ReplacedModules | undefined,
  ): PreparedModule | Promise<PreparedModule> {
    const prepared = this.getPrepared(id)
    if (prepared) {
      return prepared
    }
    // a module that a mock replaces is not fetched, so the result is only for this request
    if (replaced) {
      return this.prepareModule(id, replaced)
    }
    const { preparing } = this.shared
    let promise = preparing.get(id)
    if (!promise) {
      promise = this.prepareModule(id, undefined).finally(() => preparing.delete(id))
      preparing.set(id, promise)
    }
    return promise
  }

  private async prepareModule(
    id: string,
    replaced: ReplacedModules | undefined,
  ): Promise<PreparedModule> {
    const { environment, shared } = this
    let node = environment.moduleGraph.getModuleById(id)
    if (node && !node.transformResult) {
      // the file changed after another session fetched the module
      const result = await this.options.fetch(node.url, undefined)
      if ('id' in result) {
        shared.results.set(id, result)
      }
      node = environment.moduleGraph.getModuleById(id)
    }
    const result = shared.results.get(id)!
    const transformResult = node?.transformResult
    const analysis = transformResult?.__vitestModuleAnalysis
    if (!analysis) {
      throw new Error(`[vitest] "${id}" was not transformed for the module loader.`)
    }
    let isShared = true
    const importer = result.file || id
    // the reads in the code of an export matter only if other code uses the export
    const reads = getImportReads(analysis.uses?.always, analysis.imports.length)
    const canDefer = (index: number) =>
      !!analysis.exports && !reads.has(index) && !analysis.exports.star.includes(index)
    const imports = await Promise.all(
      analysis.imports.map(async (declaration, index): Promise<LoaderImport> => {
        const { specifier, names, namespace } = declaration
        let target: LoaderTarget
        try {
          target =
            (canDefer(index) && !replaced?.urls.has(specifier)
              ? await this.defer(specifier)
              : undefined) ??
            // only the files of the imported names of a package run, if the import has only names
            (await this.resolve(specifier, importer, namespace ? null : names, replaced))
        } catch (error) {
          target = { error }
        }
        if (typeof target === 'object' && ('error' in target || 'mocked' in target)) {
          isShared = false
        }
        return names ? [specifier, target, names] : [specifier, target]
      }),
    )
    const calls = getStaticMocks(environment, id, transformResult)
    if (calls?.length) {
      isShared = false
    }
    const [mocks, requireActual, requireMock] = await Promise.all([
      resolveMockPaths(environment, getSpecifiers(calls, 'mock', 'unmock'), importer),
      this.resolveRequired(getSpecifiers(calls, 'requireActual'), importer, undefined),
      this.resolveRequired(getSpecifiers(calls, 'requireMock'), importer, replaced),
    ])
    const module: LoaderModule = {
      n: shared.getOrdinal(id),
      id,
      url: result.url,
      imports,
      exports: analysis.exports,
    }
    if (result.file !== id) {
      module.file = result.file
    }
    const getIndexes = (key: 'defer' | 'namespaceImport') =>
      analysis.imports.flatMap((declaration, index) => (declaration[key] ? [index] : []))
    const defer = getIndexes('defer')
    if (defer.length) {
      module.defer = defer
    }
    const namespaces = getIndexes('namespaceImport')
    if (namespaces.length) {
      module.namespaces = namespaces
    }
    const { code, sourceMap } = readSource(transformResult, result)
    if (shared.codeFile) {
      module.position = shared.addCode(code, sourceMap)
    } else {
      module.code = code
      if (sourceMap !== undefined) {
        module.sourceMap = sourceMap
      }
    }
    const { lazyImports } = this.options
    if (
      !lazyImports ||
      lazyImports.hasSideEffects(environment, id, result.file, analysis.sideEffects)
    ) {
      module.sideEffects = true
    }
    if (analysis.topLevelAwait) {
      module.topLevelAwait = true
    }
    // the transformed code tells it, the source of a plugin (like JSON) can look like CommonJS
    if (analysis.commonjs) {
      module.commonjs = true
    }
    if (isNodeMode(result.file)) {
      module.nodeMode = true
    }
    if (analysis.reexportOnly) {
      module.reexportOnly = true
    }
    if (analysis.hoistedMocks) {
      module.hoistedMocks = true
    }
    if (analysis.exportsEnd !== undefined) {
      module.exportsEnd = analysis.exportsEnd
    }
    if (mocks) {
      module.mocks = mocks
    }
    if (requireActual) {
      module.requireActual = requireActual
    }
    if (requireMock) {
      module.requireMock = requireMock
    }
    const uses = getSelectionUses(analysis.uses, imports)
    if (uses) {
      module.uses = uses
    }
    const prepared: PreparedModule = {
      id,
      path: importer,
      transformResult,
      module,
      json: isShared ? JSON.stringify(module) : undefined,
      reads,
    }
    if (isShared) {
      shared.prepared.set(id, prepared)
    }
    return prepared
  }

  // like `vi.importActual` and `vi.importMock`, but before the module runs
  private async resolveRequired(
    specifiers: Set<string>,
    importer: string,
    replaced: ReplacedModules | undefined,
  ): Promise<Record<string, LoaderTarget> | undefined> {
    const paths = await resolveMockPaths(this.environment, specifiers, importer)
    if (!paths) {
      return undefined
    }
    const required: Record<string, LoaderTarget> = {}
    await Promise.all(
      Object.entries(paths).map(async ([specifier, path]) => {
        // the fetch of a path that does not resolve has the error of a missing import
        required[specifier] = await this.resolve(
          path ? path.url : specifier,
          importer,
          null,
          replaced,
        ).catch((error) => ({ error }))
      }),
    )
    return required
  }

  /**
   * Returns the static import graph of the module with the code of every
   * module in it, except the modules that the module loader has.
   */
  async fetch(
    url: string,
    importer: string | undefined,
    { acks, testFile, original = false, deferred }: Omit<FetchModuleGraphOptions, 'session'>,
  ): Promise<LoaderGraph> {
    this.acknowledge(acks)
    const { known, shared } = this
    const { ids } = shared
    const prepare = this.prepare.bind(this)
    const getPrepared = this.getPrepared.bind(this)
    const resolve = this.resolve.bind(this)
    const packed: string[] = []
    const modules: LoaderModule[] = []
    const added = new Map<string, PreparedModule | Promise<PreparedModule>>()
    const pending: Promise<void>[] = []
    let replaced: ReplacedModules | undefined

    // a name leads to a deferred module only if there is one, so the names wait for the graph
    const demands: (() => Promise<void>)[] = []
    const demanded = new Set<string>()

    function visit(target: LoaderTarget): void {
      if (typeof target !== 'number') {
        return
      }
      const stack = [target]
      while (stack.length) {
        const id = ids[stack.pop()!]
        if (known.has(id) || added.has(id)) {
          continue
        }
        const prepared = prepare(id, replaced)
        added.set(id, prepared)
        if (prepared instanceof Promise) {
          pending.push(
            prepared.then((module) => {
              added.set(id, module)
              add(module, []).forEach(visit)
            }),
          )
        } else {
          add(prepared, stack)
        }
      }
    }

    // returns the numbers of the modules that the module imports
    function add(prepared: PreparedModule, targets: number[]): number[] {
      let { module, json } = prepared
      if (replaced) {
        const imports = replaceMocked(module.imports, replaced, ids)
        if (imports) {
          module = { ...module, imports }
          json = undefined
        }
      }
      if (json === undefined) {
        modules.push(module)
      } else {
        packed.push(json)
      }
      for (const [, target] of module.imports) {
        if (typeof target === 'number') {
          targets.push(target)
        }
      }
      for (const required of [module.requireActual, module.requireMock]) {
        for (const specifier in required) {
          const target = required[specifier]
          if (typeof target === 'number') {
            targets.push(target)
          }
          demands.push(() => demand(target, null))
        }
      }
      demands.push(async () => {
        await Promise.all(
          Array.from(prepared.reads, ([index, names]) => demand(module.imports[index][1], names)),
        )
        if (module.exports && module.exports.star.length > 1) {
          await demandConflicts(module)
        }
      })
      return targets
    }

    async function getModule(target: LoaderTarget): Promise<PreparedModule | undefined> {
      if (typeof target !== 'number') {
        return undefined
      }
      const id = ids[target]
      return added.get(id) ?? getPrepared(id)
    }

    // sends the modules that declare the names, `null` is the namespace
    async function demand(target: LoaderTarget, names: Iterable<string> | null): Promise<void> {
      const prepared = await getModule(target)
      const exports = prepared?.module.exports
      if (!prepared || !exports) {
        return
      }
      const { module, id } = prepared
      const waiting: Promise<void>[] = []
      for (const name of names ?? [...exports.names, '*']) {
        const key = `${id}\0${name}`
        if (demanded.has(key)) {
          continue
        }
        demanded.add(key)
        const from = exports.from
        if (from && Object.hasOwn(from, name)) {
          const [index, imported] = from[name]
          waiting.push(demandImport(prepared, index, imported === null ? null : [imported]))
        } else if (exports.names.includes(name)) {
          const uses = module.uses?.exports
          if (uses && Object.hasOwn(uses, name)) {
            for (const [index, names] of getImportReads(uses[name], 0)) {
              waiting.push(demandImport(prepared, index, names && [...names]))
            }
          }
        } else if (name !== 'default') {
          for (const index of exports.star) {
            waiting.push(demand(module.imports[index][1], name === '*' ? null : [name]))
          }
        }
      }
      await Promise.all(waiting)
    }

    async function demandImport(
      { module, path }: PreparedModule,
      index: number,
      names: string[] | null,
    ): Promise<void> {
      let target = module.imports[index][1]
      if (isDeferred(target)) {
        try {
          target = await resolve(target.url, path, names)
        } catch {
          // the module loader asks for the module and gets the error
          return
        }
        visit(target)
      }
      await demand(target, names)
    }

    async function getExportNames(
      target: LoaderTarget,
      visited: Set<string>,
    ): Promise<Set<string>> {
      const names = new Set<string>()
      const prepared = await getModule(target)
      if (!prepared?.module.exports || visited.has(prepared.id)) {
        return names
      }
      visited.add(prepared.id)
      const { exports, imports } = prepared.module
      for (const name of exports.names) {
        names.add(name)
      }
      for (const index of exports.star) {
        for (const name of await getExportNames(imports[index][1], visited)) {
          names.add(name)
        }
      }
      return names
    }

    // two `export *` with the same name conflict only if they give different bindings,
    // so the module loader needs the modules that declare them
    async function demandConflicts({ exports, imports }: LoaderModule): Promise<void> {
      const seen = new Set<string>()
      const conflicts = new Set<string>()
      for (const index of exports!.star) {
        for (const name of await getExportNames(imports[index][1], new Set())) {
          if (seen.has(name) && !exports!.names.includes(name)) {
            conflicts.add(name)
          }
          seen.add(name)
        }
      }
      if (conflicts.size) {
        await Promise.all(exports!.star.map((index) => demand(imports[index][1], conflicts)))
      }
    }

    let loaded: Record<string, LoaderTarget> | undefined
    let root: LoaderTarget
    // the static mocks of the test file are known after the server transforms it
    const loadReplaced = async () => {
      if (testFile) {
        replaced = await this.options.getReplacedModules?.(testFile)
      }
    }
    if (deferred) {
      await loadReplaced()
      loaded = {}
      const targets = await Promise.all(
        deferred.map((request) =>
          resolve(request.url, request.importer, request.names).catch((error) => ({ error })),
        ),
      )
      for (let index = 0; index < deferred.length; index++) {
        const target = targets[index]
        loaded[deferred[index].id] = target
        visit(target)
        demands.push(() => demand(target, deferred[index].names))
      }
      root = targets[0]
    } else {
      root = await resolve(url, importer, null)
      await loadReplaced()
      const id = typeof root === 'number' ? ids[root] : undefined
      if (!original && id !== undefined && replaced?.ids.has(id)) {
        root = { mocked: id, url: shared.results.get(id)?.url ?? url }
      }
      visit(root)
      demands.push(() => demand(root, null))
    }
    while (pending.length || (shared.hasDeferred && demands.length)) {
      await Promise.all(pending.length ? pending.splice(0) : demands.splice(0).map((run) => run()))
    }
    shared.flush()
    const response = ++this.lastResponse
    this.responses.set(response, Array.from(added.keys()))
    const graph: LoaderGraph = { root, modules, response }
    if (packed.length) {
      graph.packed = `[${packed.join(',')}]`
    }
    if (shared.codeFile) {
      graph.codeFile = shared.codeFile
    }
    if (loaded) {
      graph.deferred = loaded
    }
    return graph
  }
}

// the prepared module imports the modules that the mocks of this test file replace
function replaceMocked(
  imports: LoaderImport[],
  replaced: ReplacedModules,
  ids: string[],
): LoaderImport[] | undefined {
  let result: LoaderImport[] | undefined
  for (let index = 0; index < imports.length; index++) {
    const [specifier, target, names] = imports[index]
    const id =
      typeof target === 'number' ? ids[target] : isDeferred(target) ? target.deferred : undefined
    if (id !== undefined && replaced.ids.has(id)) {
      result ??= imports.slice()
      const mocked: LoaderTarget = { mocked: id, url: specifier }
      result[index] = names ? [specifier, mocked, names] : [specifier, mocked]
    }
  }
  return result
}

function isDeferred(target: LoaderTarget): target is LoaderDeferred {
  return typeof target === 'object' && 'deferred' in target
}

// the names that the reads have for each import, `null` for the namespace.
// Without known reads, the code can read every import
function getImportReads(
  uses: string[] | undefined,
  count: number,
): Map<number, Set<string> | null> {
  const reads = new Map<number, Set<string> | null>()
  if (!uses) {
    for (let index = 0; index < count; index++) {
      reads.set(index, null)
    }
    return reads
  }
  for (const use of uses) {
    const index = Number.parseInt(use)
    const end = String(index).length
    const names = reads.get(index)
    if (use[end] === '*') {
      reads.set(index, null)
    } else if (names) {
      names.add(use.slice(end + 1))
    } else if (names === undefined) {
      reads.set(index, new Set([use.slice(end + 1)]))
    }
  }
  return reads
}

// the module loader selects only the modules that it has and the files of a package without side effects
function getSelectionUses(
  uses: LoaderUses | undefined,
  imports: LoaderModule['imports'],
): LoaderUses | undefined {
  const isSelected = (use: string) => {
    const target = imports[Number.parseInt(use)]?.[1]
    return (
      typeof target === 'number' ||
      (typeof target === 'object' &&
        ('deferred' in target || ('externalize' in target && !!target.providers)))
    )
  }
  // the reads are not known, so the module can read every import
  if (!uses) {
    const always = imports.map((_, index) => `${index}*`).filter(isSelected)
    return always.length ? { always } : undefined
  }
  const always = uses.always.filter(isSelected)
  let exports: Record<string, string[]> | undefined
  for (const name in uses.exports) {
    const selected = uses.exports[name].filter(isSelected)
    if (selected.length) {
      ;(exports ??= {})[name] = selected
    }
  }
  if (!always.length && !exports) {
    return undefined
  }
  return exports ? { always, exports } : { always }
}

function getSpecifiers(
  calls: StaticMockCall[] | null | undefined,
  ...methods: string[]
): Set<string> {
  return new Set(calls?.flatMap((call) => (methods.includes(call.method) ? [call.specifier] : [])))
}

// like the `resolve` RPC of the module mocker
async function resolveMockPaths(
  environment: DevEnvironment,
  specifiers: Set<string>,
  importer: string,
): Promise<Record<string, LoaderMockPath | null> | undefined> {
  if (!specifiers.size) {
    return undefined
  }
  const mocks: Record<string, LoaderMockPath | null> = {}
  await Promise.all(
    Array.from(specifiers, async (specifier) => {
      const resolved = await environment.pluginContainer
        .resolveId(specifier, importer)
        .catch(() => null)
      if (!resolved) {
        mocks[specifier] = null
        return
      }
      const file = cleanUrl(resolved.id)
      mocks[specifier] = resolved.external
        ? {
            file,
            url: isBuiltin(resolved.id) ? toBuiltin(resolved.id) : resolved.id,
            id: resolved.id,
          }
        : { file, url: normalizeResolvedIdToUrl(environment, resolved.id), id: resolved.id }
    }),
  )
  return mocks
}

// the importer is `.mjs`, `.mts`, or in a package with `"type": "module"`
function isNodeMode(file: string | null): boolean {
  if (!file) {
    return false
  }
  const path = cleanUrl(file)
  const extension = extname(path)
  if (extension === '.mjs' || extension === '.mts') {
    return true
  }
  if (extension === '.cjs' || extension === '.cts') {
    return false
  }
  return lookupPackageScopeType(dirname(path)) === 'esm'
}

// the worker loads these without asking the server
function getWorkerExternal(specifier: string): LoaderExternal | undefined {
  if (isBuiltin(specifier)) {
    return { externalize: specifier, type: 'builtin' }
  }
  if (isBrowserExternal(specifier)) {
    return { externalize: toBuiltin(specifier), type: 'builtin' }
  }
  if (
    VITEST_SPECIFIER_RE.test(specifier) ||
    specifier.includes(distDir) ||
    specifier.includes(normalizedDistDir)
  ) {
    return { externalize: specifier, type: 'module' }
  }
}

function readSource(
  transformResult: TransformResult | null | undefined,
  result: FetchedModule,
): { code: string; sourceMap: string | undefined } {
  if (transformResult) {
    return getTransformResultSource(transformResult)
  }
  if ('code' in result) {
    return { code: result.code, sourceMap: undefined }
  }
  return splitSourceMap(readFileSync(result.tmp, 'utf-8'))
}
