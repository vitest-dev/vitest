import type {
  DeferredRequest,
  LoaderGraph,
  LoaderMockPath,
  LoaderModule,
  LoaderTarget,
  ModuleGraphRequest,
} from '../../../types/moduleLoader'
import type { ImportTarget } from './record'
import { randomUUID } from 'node:crypto'
import { isBuiltin, toBuiltin } from '../../../utils/modules'
import { normalizeModuleId } from '../bareModuleMocker'
import { toModuleNotFoundError } from '../utils'
import { hasKnownNames } from './exports'
import { isDeferred, isExternal, isReplaced, ModuleRecord } from './record'
import { hasAsyncExternal, removeImportAttributes } from './utils'

export type FetchModuleGraph = (
  url: string,
  importer: string | undefined,
  options: ModuleGraphRequest,
) => Promise<LoaderGraph>

/**
 * What the module loader that asks for modules gives: the loaders of a worker
 * share the graph, but each one has its own request to the server and its own evaluator.
 */
export interface ModuleGraphClient {
  fetchModuleGraph: FetchModuleGraph
  // `require` can load the external
  canRequire: (id: string) => boolean
}

const NO_IMPORTERS: ModuleRecord[] = []

/**
 * The modules that the server sent to the loaders of one Vite environment.
 * The server keeps a session for them, so it sends every module once.
 */
export class ModuleGraph {
  private records = new Map<string, ModuleRecord>()
  // the server gives every module of the session a number, the imports use it
  private ordinals: (ModuleRecord | undefined)[] = []
  // only the modules whose file is not their id
  private files = new Map<string, ModuleRecord>()
  // what each url loads, and each specifier of an importer that is not a url
  private targets = new Map<string, ImportTarget>()
  // the importers of the modules that are not records, by the id and the url that a mock can have
  private otherImporters = new Map<string, ModuleRecord[]>()
  // the modules that are imported with attributes, by their id and url without the attributes
  private attributeVariants = new Map<string, Set<ModuleRecord>>()
  private hasReplaced = false
  private pendingFetches = new Map<string, Promise<ImportTarget>>()
  // the externals with top-level `await` in their graph, `require` finds them
  private asyncExternals = new Set<string>()
  // the imports of each module that the server did not send
  private deferred = new Map<string, [importer: ModuleRecord, index: number][]>()
  // the number of the cycle of each async module, a module without a cycle has its own number
  private cycles = new Map<ModuleRecord, number>()
  private session = randomUUID()
  // the responses that are in the graph, the next request sends them to the server
  private acks: number[] = []

  constructor(private closeModuleGraph?: (session: string) => void) {}

  close(): void {
    this.closeModuleGraph?.(this.session)
  }

  get(id: string): ModuleRecord | undefined {
    return this.records.get(id)
  }

  // an importer is known by its id or by its file
  getImporter(importer: string): ModuleRecord | undefined {
    return this.records.get(importer) ?? this.files.get(importer)
  }

  // what a url or a specifier of an importer loads, if the server resolved it before
  getTarget(key: string): ImportTarget | undefined {
    return this.targets.get(key)
  }

  resolveTarget(target: LoaderTarget): ImportTarget {
    if (typeof target !== 'number') {
      return target
    }
    const record = this.ordinals[target]
    if (!record) {
      throw new Error(`[vitest] The server did not send the module ${target} of the graph.`)
    }
    return record
  }

  load(
    url: string,
    importer: string | undefined,
    key: string,
    original: boolean,
    client: ModuleGraphClient,
  ): Promise<ImportTarget> {
    const pendingKey = original ? `${key}\0original` : key
    let pending = this.pendingFetches.get(pendingKey)
    if (!pending) {
      pending = this.fetch(url, importer, key, original, client).finally(() =>
        this.pendingFetches.delete(pendingKey),
      )
      this.pendingFetches.set(pendingKey, pending)
    }
    return pending
  }

  private async fetch(
    url: string,
    importer: string | undefined,
    key: string,
    original: boolean,
    client: ModuleGraphClient,
  ): Promise<ImportTarget> {
    try {
      const graph = await client.fetchModuleGraph(url, importer, {
        session: this.session,
        acks: this.acks.splice(0),
        original,
      })
      this.insert(graph, client)
      this.acks.push(graph.response)
      const root = this.resolveTarget(graph.root)
      this.targets.set(key, root)
      return root
    } catch (error) {
      throw toModuleNotFoundError(error, url, importer)
    }
  }

  isDeferred(id: string): boolean {
    return this.deferred.has(id)
  }

  getDeferredImports(id: string): [importer: ModuleRecord, index: number][] {
    return this.deferred.get(id) ?? []
  }

  async loadDeferred(requests: DeferredRequest[], client: ModuleGraphClient): Promise<void> {
    const graph = await client.fetchModuleGraph(requests[0].url, requests[0].importer, {
      session: this.session,
      acks: this.acks.splice(0),
      deferred: requests,
    })
    this.insert(graph, client)
    this.acks.push(graph.response)
  }

  canRequire(id: string, client: ModuleGraphClient): boolean {
    return !this.asyncExternals.has(id) && client.canRequire(id)
  }

  // the modules with the external in their graph wait for `import()` from now on,
  // returns `false` if the external is known
  markAsyncExternal(externalize: string): boolean {
    if (this.asyncExternals.has(externalize)) {
      return false
    }
    this.asyncExternals.add(externalize)
    const importers: ModuleRecord[] = []
    for (const record of this.records.values()) {
      if (!record.async && record.targets.some((target) => importsExternal(target, externalize))) {
        record.async = true
        importers.push(record)
      }
    }
    propagate(importers, 'async')
    this.cycles.clear()
    return true
  }

  // both modules are async, and each one imports the other one, maybe through other modules
  isSameCycle(a: ModuleRecord, b: ModuleRecord): boolean {
    return a.async && b.async && this.getCycle(a) === this.getCycle(b)
  }

  // Tarjan's algorithm. A module in a cycle with an async module is async too
  private getCycle(root: ModuleRecord): number {
    const cycles = this.cycles
    const order = new Map<ModuleRecord, number>()
    const stack: ModuleRecord[] = []
    const visit = (record: ModuleRecord): number => {
      const position = order.size
      order.set(record, position)
      stack.push(record)
      let lowest = position
      for (const target of record.targets) {
        if (target instanceof ModuleRecord && target.async && !cycles.has(target)) {
          lowest = Math.min(lowest, order.get(target) ?? visit(target))
        }
      }
      if (lowest === position) {
        const cycle = cycles.size
        for (const member of stack.splice(stack.indexOf(record))) {
          cycles.set(member, cycle)
        }
      }
      return lowest
    }
    if (!cycles.has(root)) {
      visit(root)
    }
    return cycles.get(root)!
  }

  // the imports of known modules are known, so the flags of new modules
  // only depend on new modules and on the final flags of known modules
  private insert(graph: LoaderGraph, client: ModuleGraphClient): void {
    const added: ModuleRecord[] = []
    const packed: LoaderModule[] = graph.packed ? JSON.parse(graph.packed) : []
    for (const module of [...packed, ...graph.modules]) {
      if (this.ordinals[module.n]) {
        continue
      }
      const record = new ModuleRecord(module, graph.codeFile)
      this.ordinals[module.n] = record
      this.records.set(record.id, record)
      this.targets.set(record.url, record)
      this.addAttributeVariant(record)
      if (record.file !== null && record.file !== record.id) {
        this.files.set(record.file, record)
      }
      added.push(record)
    }
    const canRequire = (id: string) => this.canRequire(id, client)
    for (const record of added) {
      const imports = record.imports
      for (let index = 0; index < imports.length; index++) {
        let target = this.resolveTarget(imports[index][1])
        if (isDeferred(target)) {
          const id = target.deferred
          const loaded = this.records.get(id)
          if (loaded) {
            target = loaded
          } else {
            const edges = this.deferred.get(id)
            if (edges) {
              edges.push([record, index])
            } else {
              this.deferred.set(id, [[record, index]])
            }
          }
        }
        record.targets[index] = target
        if (target instanceof ModuleRecord) {
          if (target.importers) {
            target.importers.push(record)
          } else {
            target.importers = [record]
          }
          continue
        }
        this.addOtherImporter(record, target, imports[index][0])
        if (!record.async && isExternal(target) && hasAsyncExternal(target, canRequire)) {
          record.async = true
        }
      }
    }

    const importers = this.settleDeferred(added, graph.deferred, canRequire)
    propagate([...added, ...importers], 'async')
    if (importers.size) {
      this.cycles.clear()
    }
    for (const record of added) {
      record.lazy = !record.topLevelAwait && !record.sideEffects && hasKnownNames(record)
    }
    for (const record of added) {
      record.walk = record.targets.some(
        (target) => !isDeferred(target) && (!(target instanceof ModuleRecord) || !target.lazy),
      )
    }
    for (const importer of importers) {
      importer.walk ||= importer.targets.some(
        (target) => target instanceof ModuleRecord && !target.lazy,
      )
    }
    propagate([...added, ...importers], 'walk')
  }

  // the modules that imported the new modules when they were deferred
  private settleDeferred(
    added: ModuleRecord[],
    loaded: LoaderGraph['deferred'],
    canRequire: (id: string) => boolean,
  ): Set<ModuleRecord> {
    const importers = new Set<ModuleRecord>()
    const settle = (id: string, target: ImportTarget) => {
      for (const [importer, index] of this.deferred.get(id) ?? []) {
        importer.targets[index] = target
        importers.add(importer)
        if (target instanceof ModuleRecord) {
          ;(target.importers ??= []).push(importer)
        } else {
          this.addOtherImporter(importer, target, importer.imports[index][0])
          if (isExternal(target) && hasAsyncExternal(target, canRequire)) {
            importer.async = true
          }
        }
      }
      this.deferred.delete(id)
    }
    for (const record of added) {
      settle(record.id, record)
    }
    for (const id in loaded) {
      settle(id, this.resolveTarget(loaded[id]))
    }
    return importers
  }

  // the modules of the file that are imported with attributes
  getAttributeVariants(id: string): ModuleRecord[] {
    return Array.from(this.attributeVariants.get(id) ?? [])
  }

  private addAttributeVariant(record: ModuleRecord): void {
    const id = removeImportAttributes(record.id)
    if (id === record.id) {
      return
    }
    for (const key of [id, removeImportAttributes(record.url)]) {
      const variants = this.attributeVariants.get(key)
      if (variants) {
        variants.add(record)
      } else {
        this.attributeVariants.set(key, new Set([record]))
      }
    }
  }

  private addOtherImporter(record: ModuleRecord, target: ImportTarget, specifier: string): void {
    this.hasReplaced ||= isReplaced(target)
    const [id, url] = this.getMockKeys(target, specifier)
    for (const key of id === url ? [id] : [id, url]) {
      const importers = this.otherImporters.get(key)
      if (importers) {
        importers.push(record)
      } else {
        this.otherImporters.set(key, [record])
      }
    }
  }

  /**
   * The modules that import the module with the id or the url. A mock can replace the module
   * for an importer, and Node can load it, so not every one of them imports a record.
   */
  importersOf(key: string): ModuleRecord[] {
    const target = this.records.get(key) ?? this.targets.get(key)
    const importers = target instanceof ModuleRecord ? target.importers : undefined
    const others = this.otherImporters.get(key)
    const variants = this.attributeVariants.get(key)
    if (variants) {
      return [
        ...(importers ?? []),
        ...(others ?? []),
        ...Array.from(variants).flatMap((record) => record.importers ?? []),
      ]
    }
    if (importers && others) {
      return [...importers, ...others]
    }
    return importers ?? others ?? NO_IMPORTERS
  }

  // the importers for which a mock replaced the module
  getReplacedImporters(record: ModuleRecord): ModuleRecord[] | undefined {
    return this.hasReplaced ? this.otherImporters.get(record.id) : undefined
  }

  // the id and the url of the target in the mock registry, a mock replaces
  // the module for every import attribute
  getMockKeys(target: ImportTarget, specifier: string): [id: string, url: string] {
    if (target instanceof ModuleRecord) {
      return [removeImportAttributes(target.id), removeImportAttributes(target.url)]
    }
    if (isReplaced(target)) {
      return [target.mocked, target.url]
    }
    if (isDeferred(target)) {
      return [removeImportAttributes(target.deferred), removeImportAttributes(target.url)]
    }
    const id = isExternal(target) ? target.externalize : specifier
    return [normalizeModuleId(id), isBuiltin(id) ? toBuiltin(id) : id]
  }

  getResolvedMock(importer: string, rawId: string): LoaderMockPath | null | undefined {
    const mocks = this.getImporter(importer)?.mocks
    return mocks && Object.hasOwn(mocks, rawId) ? mocks[rawId] : undefined
  }

  getRequired(
    importer: string,
    rawId: string,
    method: 'requireActual' | 'requireMock',
  ): ImportTarget | undefined {
    const required = this.getImporter(importer)?.[method]
    return required && Object.hasOwn(required, rawId)
      ? this.resolveTarget(required[rawId])
      : undefined
  }
}

// an importer gets the flag of any of its imports
function propagate(records: ModuleRecord[], flag: 'async' | 'walk'): void {
  const queue: ModuleRecord[] = []
  for (const record of records) {
    if (
      record[flag] ||
      record.targets.some((target) => target instanceof ModuleRecord && target[flag])
    ) {
      record[flag] = true
      queue.push(record)
    }
  }
  while (queue.length) {
    const importers = queue.pop()!.importers
    if (!importers) {
      continue
    }
    for (const importer of importers) {
      if (!importer[flag]) {
        importer[flag] = true
        queue.push(importer)
      }
    }
  }
}

function importsExternal(target: ImportTarget, externalize: string): boolean {
  if (!isExternal(target)) {
    return false
  }
  return target.providers
    ? Object.values(target.providers).some((provider) => provider.externalize === externalize)
    : target.externalize === externalize
}
