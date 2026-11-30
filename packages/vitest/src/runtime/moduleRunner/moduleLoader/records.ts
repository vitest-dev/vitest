import type { LinkedDependency, LinkedMockPath, LinkedModule } from '../../../types/linker'
import type { ModuleRecord, ModuleLoaderOptions } from './types'
import { randomUUID } from 'node:crypto'
import { isBuiltin, toBuiltin } from '../../../utils/modules'
import { normalizeModuleId } from '../bareModuleMocker'
import { toModuleNotFoundError } from '../utils'
import { hasAsyncExternal } from './utils'

const AMBIGUOUS = '\0ambiguous'

function groupReexports(module: LinkedModule): ModuleRecord['reexports'] {
  const from = module.exports?.from
  if (!from) {
    return undefined
  }
  const reexports = new Map<string, [string, string | null][]>()
  for (const [name, [specifier, imported]] of Object.entries(from)) {
    const names = reexports.get(specifier)
    if (names) {
      names.push([name, imported])
    } else {
      reexports.set(specifier, [[name, imported]])
    }
  }
  return reexports
}

/**
 * The modules that the server sent to the loaders of one Vite environment.
 * The server keeps a session for them, so it sends every module once.
 */
export class ModuleRecords {
  readonly records: Map<string, ModuleRecord> = new Map()
  readonly files: Map<string, ModuleRecord> = new Map()
  readonly links: Map<string, LinkedDependency> = new Map()
  // the modules that import a dependency, by the id and the url that a mock can have
  readonly importersOf: Map<string, ModuleRecord[]> = new Map()
  private pendingFetches = new Map<string, Promise<LinkedDependency>>()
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
    options: Pick<ModuleLoaderOptions, 'fetchModuleGraph' | 'evaluator'>,
  ): Promise<LinkedDependency> {
    const pendingKey = original ? `${key}\0original` : key
    let pending = this.pendingFetches.get(pendingKey)
    if (!pending) {
      pending = this.fetchGraph(url, importer, key, original, options).finally(() =>
        this.pendingFetches.delete(pendingKey),
      )
      this.pendingFetches.set(pendingKey, pending)
    }
    return pending
  }

  private async fetchGraph(
    url: string,
    importer: string | undefined,
    key: string,
    original: boolean,
    options: Pick<ModuleLoaderOptions, 'fetchModuleGraph' | 'evaluator'>,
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
    const added: ModuleRecord[] = []
    for (const module of modules) {
      if (this.records.has(module.id)) {
        continue
      }
      const record: ModuleRecord = {
        module,
        dependencies: new Map(module.imports),
        async:
          module.topLevelAwait ||
          module.imports.some(([, dependency]) => hasAsyncExternal(dependency, canRequire)),
        lazy: false,
        walk: false,
        reexports: groupReexports(module),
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
  private propagate(records: ModuleRecord[], flag: 'async' | 'walk'): void {
    const importers = new Map<ModuleRecord, ModuleRecord[]>()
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
    record: ModuleRecord,
    predicate: (record: ModuleRecord) => boolean,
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
  hasKnownNames(record: ModuleRecord, visiting: Set<ModuleRecord>): boolean {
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

  // the names of a module with known names, in the order of the keys of a module namespace
  getNames(record: ModuleRecord): string[] {
    if (!record.names) {
      const names: string[] = []
      const ambiguous = new Set<string>()
      for (const [name, binding] of this.getBindings(record, new Set())) {
        if (binding === AMBIGUOUS) {
          ambiguous.add(name)
        } else {
          names.push(name)
        }
      }
      record.names = names.sort()
      record.ambiguousNames = ambiguous
    }
    return record.names
  }

  // a name that an import of a module with known names cannot read
  findExportProblem(record: ModuleRecord, name: string): 'missing' | 'ambiguous' | undefined {
    const binding = this.getBindings(record, new Set()).get(name)
    return binding === undefined ? 'missing' : binding === AMBIGUOUS ? 'ambiguous' : undefined
  }

  // the names that two `export *` give with different bindings, the module does not export them
  getAmbiguousNames(record: ModuleRecord): Set<string> {
    this.getNames(record)
    return record.ambiguousNames!
  }

  // like ResolveExport of ECMA-262: the module and the name that declare each export
  private getBindings(record: ModuleRecord, visiting: Set<ModuleRecord>): Map<string, string> {
    if (record.bindings) {
      return record.bindings
    }
    const bindings = new Map<string, string>()
    const exports = record.module.exports
    // a cycle of re-exports adds no names
    if (!exports || visiting.has(record)) {
      return bindings
    }
    visiting.add(record)
    for (const name of exports.names) {
      const origin =
        exports.from && Object.hasOwn(exports.from, name) ? exports.from[name] : undefined
      bindings.set(
        name,
        origin
          ? this.resolveOrigin(record, origin[0], origin[1], visiting)
          : `${record.module.id}\0${name}`,
      )
    }
    const starBindings = new Map<string, string>()
    for (const specifier of exports.star) {
      const source = this.records.get(String(record.dependencies.get(specifier)))
      if (!source) {
        continue
      }
      for (const [name, binding] of this.getBindings(source, visiting)) {
        if (name === 'default' || bindings.has(name)) {
          continue
        }
        const current = starBindings.get(name)
        starBindings.set(name, current === undefined || current === binding ? binding : AMBIGUOUS)
      }
    }
    for (const [name, binding] of starBindings) {
      bindings.set(name, binding)
    }
    visiting.delete(record)
    record.bindings = bindings
    return bindings
  }

  private resolveOrigin(
    record: ModuleRecord,
    specifier: string,
    name: string | null,
    visiting: Set<ModuleRecord>,
  ): string {
    const dependency = record.dependencies.get(specifier)
    const source = typeof dependency === 'string' ? this.records.get(dependency) : undefined
    if (!source) {
      const key =
        typeof dependency === 'object' && 'externalize' in dependency
          ? dependency.externalize
          : specifier
      return `${key}\0${name ?? '*'}`
    }
    if (name === null) {
      return `${source.module.id}\0*`
    }
    return this.getBindings(source, visiting).get(name) ?? `${source.module.id}\0${name}`
  }
}
