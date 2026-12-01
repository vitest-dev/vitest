import type { LinkedDependency, LinkedExternal } from '../../../types/linker'
import type { ModuleRecords } from './records'
import type { ModuleRecord } from './types'

const RUN = 0
const EXPORT = 1
const NAMESPACE = 2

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
  readonly providers: Map<LinkedExternal, Set<string>> = new Map()
  // changes when a module is selected, a walk before the change did not run it
  version = 0
  private exports = new Map<ModuleRecord, Set<string>>()
  private namespaces = new Set<ModuleRecord>()
  private steps: Step[] = []

  constructor(private shared: ModuleRecords) {}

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
    this.useImports(record, record.module.uses?.always)
  }

  private walkImporters(record: ModuleRecord): void {
    const stack = [record]
    while (stack.length) {
      const importers = this.shared.importersOf.get(stack.pop()!.module.id)
      for (const importer of importers ?? []) {
        if (!this.walked.has(importer)) {
          this.walked.add(importer)
          stack.push(importer)
        }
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
      const dependency = record.module.imports[index]?.[1]
      const end = String(index).length
      const namespace = use[end] === '*'
      const name = namespace ? '' : use.slice(end + 1)
      const source =
        typeof dependency === 'string' ? this.shared.records.get(dependency) : undefined
      if (source) {
        this.steps.push([source, namespace ? NAMESPACE : EXPORT, name])
      } else {
        this.useProvider(record, dependency, namespace ? null : name)
      }
    }
  }

  // `null` uses every name of the import
  private useProvider(
    record: ModuleRecord,
    dependency: LinkedDependency | undefined,
    name: string | null,
  ): void {
    if (typeof dependency !== 'object' || !('externalize' in dependency) || !dependency.providers) {
      return
    }
    let used = this.providers.get(dependency)
    if (!used) {
      used = new Set()
      this.providers.set(dependency, used)
    }
    const size = used.size
    for (const provided of name === null ? Object.keys(dependency.providers) : [name]) {
      if (Object.hasOwn(dependency.providers, provided)) {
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
    const exports = record.module.exports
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
      const source = this.getSource(record, origin[0])
      if (source) {
        this.steps.push([source, origin[1] === null ? NAMESPACE : EXPORT, origin[1] ?? ''])
      } else {
        this.useProvider(record, record.dependencies.get(origin[0]), origin[1])
      }
      return
    }
    if (exports.names.includes(name)) {
      const uses = record.module.uses?.exports
      if (uses && Object.hasOwn(uses, name)) {
        this.useImports(record, uses[name])
      }
      return
    }
    if (name === 'default') {
      return
    }
    for (const specifier of exports.star) {
      const source = this.getSource(record, specifier)
      if (!source) {
        continue
      }
      if (!this.shared.hasKnownNames(source)) {
        this.steps.push([source, RUN, ''])
      } else if (this.shared.getNames(source).includes(name)) {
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
    if (!this.shared.hasKnownNames(record)) {
      return
    }
    for (const name of this.shared.getNames(record)) {
      this.steps.push([record, EXPORT, name])
    }
  }

  private getSource(record: ModuleRecord, specifier: string): ModuleRecord | undefined {
    const dependency = record.dependencies.get(specifier)
    return typeof dependency === 'string' ? this.shared.records.get(dependency) : undefined
  }
}
