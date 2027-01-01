import type { LoaderExternal } from '../../../types/moduleLoader'
import type { ModuleGraph } from './graph'
import type { ImportTarget } from './record'
import { exportsName, getNames, hasKnownNames } from './exports'
import { isDeferred, isExternal, ModuleRecord } from './record'

const RUN = 0
const EXPORT = 1
const NAMESPACE = 2

// an import of a module that is not in the graph of the loader
export type MissingImport = [record: ModuleRecord, index: number, name: string | null]

type Step = [record: ModuleRecord, kind: 0 | 1 | 2, name: string]

/**
 * The lazy modules that run before the module that imports them: the code that runs
 * reads one of their exports. The other lazy modules run only if a read finds them.
 */
export class ModuleSelection {
  readonly selected: Set<ModuleRecord> = new Set()
  // the lazy modules with a selected module in their graph, their walk runs it
  readonly walked: Set<ModuleRecord> = new Set()
  // the names that the code reads from an import of a package without side effects,
  // the files that declare them run before the module that imports them
  readonly providers: Map<LoaderExternal, Set<string>> = new Map()
  // changes when a module is selected, a walk before the change did not run it
  version = 0
  private exports = new Map<ModuleRecord, Set<string>>()
  private namespaces = new Set<ModuleRecord>()
  private steps: Step[] = []

  private missing: MissingImport[] = []
  // the modules of `import defer`, a read runs them, so they need every module of their graph
  private deferred: ModuleRecord[] = []

  constructor(
    private graph: ModuleGraph,
    private isEntered: (record: ModuleRecord) => boolean,
  ) {}

  takeMissing(): MissingImport[] {
    return this.missing.splice(0)
  }

  takeDeferred(): ModuleRecord[] {
    return this.deferred.splice(0)
  }

  // the modules of the imports are in the graph now
  resume(imports: MissingImport[]): void {
    for (const [record, index, name] of imports) {
      this.useImport(record, index, name)
    }
    this.flush()
  }

  // the modules that are not lazy run with the graph
  enter(records: ModuleRecord[]): void {
    for (const record of records) {
      if (!record.lazy) {
        this.steps.push([record, RUN, ''])
      }
    }
    this.flush()
  }

  // the module runs and other code gets its namespace
  root(record: ModuleRecord): void {
    this.steps.push([record, NAMESPACE, ''], [record, RUN, ''])
    this.flush()
  }

  private flush(): void {
    while (this.steps.length) {
      const [record, kind, name] = this.steps.pop()!
      if (kind === RUN) {
        this.run(record)
      } else if (kind === EXPORT) {
        this.useExport(record, name)
      } else {
        this.useNamespace(record)
      }
    }
  }

  private run(record: ModuleRecord): void {
    if (this.selected.has(record)) {
      return
    }
    this.selected.add(record)
    this.version++
    this.walkImporters(record)
    this.useImports(record, record.uses?.always)
  }

  private walkImporters(record: ModuleRecord): void {
    const stack = [record]
    while (stack.length) {
      const current = stack.pop()!
      this.walk(current.importers, stack)
      this.walk(this.graph.getReplacedImporters(current), stack)
    }
  }

  private walk(importers: ModuleRecord[] | undefined, stack: ModuleRecord[]): void {
    if (!importers) {
      return
    }
    for (const importer of importers) {
      if (!this.walked.has(importer)) {
        this.walked.add(importer)
        stack.push(importer)
      }
    }
  }

  // `2:name` is a name of the import with the index 2, `2*` is its namespace
  private useImports(record: ModuleRecord, uses: string[] | undefined): void {
    if (!uses) {
      return
    }
    for (const use of uses) {
      const index = Number.parseInt(use)
      const end = String(index).length
      this.useImport(record, index, use[end] === '*' ? null : use.slice(end + 1))
    }
  }

  // `null` uses the namespace of the import
  private useImport(record: ModuleRecord, index: number, name: string | null): void {
    const target = record.targets[index]
    if (isDeferred(target) || (target instanceof ModuleRecord && !this.isEntered(target))) {
      this.missing.push([record, index, name])
    } else if (record.defer?.has(index)) {
      if (target instanceof ModuleRecord) {
        this.deferred.push(target)
      }
    } else if (target instanceof ModuleRecord) {
      this.steps.push([target, name === null ? NAMESPACE : EXPORT, name ?? ''])
    } else {
      this.useProvider(record, target, name)
    }
  }

  // `null` uses every name of the import
  private useProvider(
    record: ModuleRecord,
    target: ImportTarget | undefined,
    name: string | null,
  ): void {
    if (!isExternal(target) || !target.providers) {
      return
    }
    let used = this.providers.get(target)
    if (!used) {
      used = new Set()
      this.providers.set(target, used)
    }
    const size = used.size
    for (const provided of name === null ? Object.keys(target.providers) : [name]) {
      if (Object.hasOwn(target.providers, provided)) {
        used.add(provided)
      }
    }
    // a module that ran before the name was used loads the file in its next walk
    if (used.size !== size) {
      this.version++
      this.walked.add(record)
      this.walkImporters(record)
    }
  }

  // like the link of ES modules, a re-export uses the binding of the module that declares it
  private useExport(record: ModuleRecord, name: string): void {
    const exports = record.exports
    if (!exports) {
      this.steps.push([record, RUN, ''])
      return
    }
    let used = this.exports.get(record)
    if (!used) {
      used = new Set()
      this.exports.set(record, used)
    }
    if (used.has(name)) {
      return
    }
    used.add(name)
    // the module that the import names runs like in ES modules, its other re-exports do not
    this.steps.push([record, RUN, ''])
    const origin =
      exports.from && Object.hasOwn(exports.from, name) ? exports.from[name] : undefined
    if (origin) {
      this.useImport(record, origin[0], origin[1])
      return
    }
    if (exports.names.includes(name)) {
      const uses = record.uses?.exports
      if (uses && Object.hasOwn(uses, name)) {
        this.useImports(record, uses[name])
      }
      return
    }
    if (name === 'default') {
      return
    }
    for (const index of exports.star) {
      const source = record.targets[index]
      if (!(source instanceof ModuleRecord)) {
        continue
      }
      if (!hasKnownNames(source)) {
        this.steps.push([source, RUN, ''])
      } else if (exportsName(source, name)) {
        this.steps.push([source, EXPORT, name])
      }
    }
  }

  private useNamespace(record: ModuleRecord): void {
    if (this.namespaces.has(record)) {
      return
    }
    this.namespaces.add(record)
    this.steps.push([record, RUN, ''])
    if (!hasKnownNames(record)) {
      return
    }
    for (const name of getNames(record)) {
      this.steps.push([record, EXPORT, name])
    }
  }
}
