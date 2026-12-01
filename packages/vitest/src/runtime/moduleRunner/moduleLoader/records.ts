import type { LinkedDependency, LinkedMockPath, LinkedModule } from '../../../types/linker'
import type { LoaderEvaluator, ModuleRecord, ModuleLoaderOptions } from './types'
import { randomUUID } from 'node:crypto'
import { isBuiltin, toBuiltin } from '../../../utils/modules'
import { normalizeModuleId } from '../bareModuleMocker'
import { toModuleNotFoundError } from '../utils'
import { hasAsyncExternal } from './utils'

const AMBIGUOUS = '\0ambiguous'

export interface ExportConflict {
  // the module with the line that imports the module with the conflict
  record: ModuleRecord
  specifier: string
  // the name in that line, `null` for `export *`
  imported: string | null
  // the name that two `export *` give in the module with the conflict
  name: string
}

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
  // the externals with top-level `await` in their graph, `require` finds them
  private asyncExternals = new Set<string>()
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
      this.insert(graph.modules, (id) => this.canRequire(id, options.evaluator))
      this.acks.push(graph.response)
      this.links.set(key, graph.root)
      return graph.root
    } catch (error) {
      throw toModuleNotFoundError(error, url, importer)
    }
  }

  canRequire(id: string, evaluator: Pick<LoaderEvaluator, 'canRequireExternalModule'>): boolean {
    return !this.asyncExternals.has(id) && evaluator.canRequireExternalModule(id)
  }

  // the modules with the external in their graph wait for `import()` from now on,
  // returns `false` if the external is known
  markAsyncExternal(externalize: string): boolean {
    if (this.asyncExternals.has(externalize)) {
      return false
    }
    this.asyncExternals.add(externalize)
    const records = Array.from(this.records.values())
    for (const record of records) {
      if (
        record.module.imports.some(([, dependency]) => importsExternal(dependency, externalize))
      ) {
        record.async = true
      }
    }
    this.propagate(records, 'async')
    return true
  }

  // the imports of known modules are known, so the flags of new modules
  // only depend on new modules and on the final flags of known modules
  private insert(modules: LinkedModule[], canRequire: (id: string) => boolean): void {
    const added: ModuleRecord[] = []
    for (const module of modules) {
      if (this.records.has(module.id)) {
        continue
      }
      const dependencies = new Map<string, LinkedDependency>()
      for (const [specifier, dependency] of module.imports) {
        dependencies.set(specifier, dependency)
      }
      const record: ModuleRecord = {
        module,
        dependencies,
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
        !record.module.topLevelAwait && !record.module.eager && this.hasKnownNames(record)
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

  getRequired(
    importer: string,
    rawId: string,
    method: 'requireActual' | 'requireMock',
  ): LinkedDependency | undefined {
    const required = (this.records.get(importer) ?? this.files.get(importer))?.module[method]
    return required && Object.hasOwn(required, rawId) ? required[rawId] : undefined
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
  hasKnownNames(record: ModuleRecord, visiting: Set<ModuleRecord> = new Set()): boolean {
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
    if (record.names) {
      return record.names
    }
    const exports = record.module.exports
    if (!exports) {
      return (record.names = [])
    }
    // the server sends them sorted
    const own = exports.names
    if (!exports.star.length) {
      return (record.names = own)
    }
    // the loops use indexes, the code runs once per worker and should not allocate iterators
    const names = own.slice()
    const seen = new Set(own)
    const ambiguous = new Set<string>()
    for (let index = 0; index < exports.star.length; index++) {
      const source = this.getStarRecord(record, exports.star[index])
      if (!source) {
        continue
      }
      const sourceNames = this.getNames(source)
      for (let nameIndex = 0; nameIndex < sourceNames.length; nameIndex++) {
        const name = sourceNames[nameIndex]
        if (name === 'default' || ambiguous.has(name)) {
          continue
        }
        if (!seen.has(name)) {
          seen.add(name)
          names.push(name)
          continue
        }
        if (includesSorted(own, name)) {
          continue
        }
        const first = this.findStarSourceBefore(record, index, name)
        if (first && first !== source && !this.isSameBinding(first, source, name)) {
          ambiguous.add(name)
        }
      }
      if (source.ambiguousNames) {
        for (const name of source.ambiguousNames) {
          if (name !== 'default' && !includesSorted(own, name)) {
            ambiguous.add(name)
          }
        }
      }
    }
    record.ambiguousNames = ambiguous
    return (record.names = (
      ambiguous.size ? names.filter((name) => !ambiguous.has(name)) : names
    ).sort())
  }

  private getStarRecord(record: ModuleRecord, specifier: string): ModuleRecord | undefined {
    return this.records.get(String(record.dependencies.get(specifier)))
  }

  // the first of the `export *` sources before `end` that exports the name
  private findStarSourceBefore(
    record: ModuleRecord,
    end: number,
    name: string,
  ): ModuleRecord | undefined {
    const star = record.module.exports!.star
    for (let index = 0; index < end; index++) {
      const source = this.getStarRecord(record, star[index])
      if (source && includesSorted(this.getNames(source), name)) {
        return source
      }
    }
    return undefined
  }

  // the specifier of the first `export *` whose module exports the name, for a module with known names
  findStarSource(record: ModuleRecord, name: string): string | undefined {
    for (const specifier of record.module.exports?.star ?? []) {
      const source = this.records.get(String(record.dependencies.get(specifier)))
      if (source && includesSorted(this.getNames(source), name)) {
        return specifier
      }
    }
    return undefined
  }

  // a name that an import of a module with known names cannot read
  findExportProblem(record: ModuleRecord, name: string): 'missing' | 'ambiguous' | undefined {
    if (includesSorted(this.getNames(record), name)) {
      return undefined
    }
    return record.ambiguousNames?.has(name) ? 'ambiguous' : 'missing'
  }

  // the names that two `export *` give with different bindings, the module does not export them
  getAmbiguousNames(record: ModuleRecord): Set<string> {
    this.getNames(record)
    return (record.ambiguousNames ??= new Set())
  }

  /**
   * Like V8, a conflict of two `export *` in a module that the name resolves through is
   * reported for that module, at the line that imports it.
   * `undefined` if the conflict is in `record` itself.
   */
  findConflict(record: ModuleRecord, name: string): ExportConflict | undefined {
    const conflict = this.walkConflict(record, name, new Set())
    return typeof conflict === 'object' ? conflict : undefined
  }

  // `true` if the module itself has the conflict
  private walkConflict(
    record: ModuleRecord,
    name: string,
    visiting: Set<ModuleRecord>,
  ): ExportConflict | boolean {
    const exports = record.module.exports
    if (!exports || visiting.has(record)) {
      return false
    }
    visiting.add(record)
    try {
      if (exports.names.includes(name)) {
        const origin =
          exports.from && Object.hasOwn(exports.from, name) ? exports.from[name] : undefined
        const source = origin && this.records.get(String(record.dependencies.get(origin[0])))
        if (!origin || origin[1] === null || !source) {
          return false
        }
        const imported = origin[1]
        const conflict = this.walkConflict(source, imported, visiting)
        return conflict === true
          ? { record, specifier: origin[0], imported, name: imported }
          : conflict
      }
      if (name === 'default') {
        return false
      }
      let found: string | undefined
      for (const specifier of exports.star) {
        const source = this.records.get(String(record.dependencies.get(specifier)))
        if (
          !source ||
          (source.names && !includesSorted(source.names, name) && !source.ambiguousNames?.has(name))
        ) {
          continue
        }
        const conflict = this.walkConflict(source, name, visiting)
        if (conflict === true) {
          return { record, specifier, imported: null, name }
        }
        if (conflict) {
          return conflict
        }
        const binding = this.resolveExport(source, name, new Set())
        if (binding === undefined) {
          continue
        }
        if (found !== undefined && found !== binding) {
          return true
        }
        found = binding
      }
      return false
    } finally {
      visiting.delete(record)
    }
  }

  // two `export *` sources give the same name, it is exported if both give the same binding
  private isSameBinding(a: ModuleRecord, b: ModuleRecord, name: string): boolean {
    return this.resolveExport(a, name, new Set()) === this.resolveExport(b, name, new Set())
  }

  // like ResolveExport of ECMA-262: the module and the name that declare the export
  private resolveExport(
    record: ModuleRecord,
    name: string,
    visiting: Set<ModuleRecord>,
  ): string | undefined {
    const exports = record.module.exports
    // a cycle of re-exports gives no binding
    if (!exports || visiting.has(record)) {
      return undefined
    }
    visiting.add(record)
    try {
      if (exports.names.includes(name)) {
        const origin =
          exports.from && Object.hasOwn(exports.from, name) ? exports.from[name] : undefined
        return origin
          ? this.resolveOrigin(record, origin[0], origin[1], visiting)
          : `${record.module.id}\0${name}`
      }
      if (name === 'default') {
        return undefined
      }
      let found: string | undefined
      for (const specifier of exports.star) {
        const source = this.records.get(String(record.dependencies.get(specifier)))
        // the names of the sources are usually known, so only the sources of the name are searched
        if (
          !source ||
          (source.names && !includesSorted(source.names, name) && !source.ambiguousNames?.has(name))
        ) {
          continue
        }
        const binding = this.resolveExport(source, name, visiting)
        if (binding === undefined) {
          continue
        }
        if (binding === AMBIGUOUS || (found !== undefined && found !== binding)) {
          return AMBIGUOUS
        }
        found = binding
      }
      return found
    } finally {
      visiting.delete(record)
    }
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
    return this.resolveExport(source, name, visiting) ?? `${source.module.id}\0${name}`
  }
}

function importsExternal(dependency: LinkedDependency, externalize: string): boolean {
  if (typeof dependency !== 'object' || !('externalize' in dependency)) {
    return false
  }
  return dependency.providers
    ? Object.values(dependency.providers).some((provider) => provider.externalize === externalize)
    : dependency.externalize === externalize
}

// a binary search, `names` is sorted like `Array.prototype.sort()` sorts strings
function includesSorted(names: string[], name: string): boolean {
  let low = 0
  let high = names.length - 1
  while (low <= high) {
    const middle = (low + high) >>> 1
    const value = names[middle]
    if (value === name) {
      return true
    }
    if (value < name) {
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return false
}
