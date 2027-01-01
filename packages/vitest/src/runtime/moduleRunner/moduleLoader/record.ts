import type {
  LoaderDeferred,
  LoaderError,
  LoaderExports,
  LoaderExternal,
  LoaderImport,
  LoaderMockPath,
  LoaderModule,
  LoaderReplaced,
  LoaderTarget,
  LoaderUses,
} from '../../../types/moduleLoader'
import fs from 'node:fs'

const { openSync, readSync } = fs

// the server appends to the files, and the worker keeps them open
const codeFiles = new Map<string, number>()

function readCode(file: string, start: number, length: number): string {
  let fd = codeFiles.get(file)
  if (fd === undefined) {
    fd = openSync(file, 'r')
    codeFiles.set(file, fd)
  }
  const buffer = Buffer.allocUnsafe(length)
  for (let read = 0; read < length;) {
    const count = readSync(fd, buffer, read, length - read, start + read)
    if (!count) {
      throw new Error(`[vitest] The code of the modules in "${file}" is not complete.`)
    }
    read += count
  }
  return buffer.toString('utf-8')
}

/**
 * What an import loads: an inlined module, a module that Node loads, a module that
 * a static `vi.mock` replaced, or the error of an import that cannot load.
 */
export type ImportTarget =
  | ModuleRecord
  | LoaderExternal
  | LoaderReplaced
  | LoaderError
  | LoaderDeferred

export interface ModuleSource {
  code: string
  readonly sourceMap: string | undefined
}

/**
 * A module that the server sent. The loaders of one Vite environment share it.
 */
export class ModuleRecord {
  readonly id: string
  readonly url: string
  readonly file: string | null
  // the static imports in source order: the specifier and the names that the import must export
  readonly imports: LoaderImport[]
  // what each import loads, `__module_runner_import__(index)` imports `targets[index]`
  readonly targets: ImportTarget[]
  // the indexes of the `import * as` imports
  readonly namespaces: Set<number> | undefined
  // the indexes of the `import defer` imports
  readonly defer: Set<number> | undefined
  readonly exports: LoaderExports | null
  readonly uses: LoaderUses | undefined
  readonly sideEffects: boolean
  readonly topLevelAwait: boolean
  readonly commonjs: boolean
  readonly nodeMode: boolean
  readonly reexportOnly: boolean
  readonly hoistedMocks: boolean
  readonly exportsEnd: number | undefined
  readonly mocks: Record<string, LoaderMockPath | null> | undefined
  readonly requireActual: Record<string, LoaderTarget> | undefined
  readonly requireMock: Record<string, LoaderTarget> | undefined
  // the re-exported names of each import and the names in the import, `null` for its namespace
  readonly reexports: Map<number, [name: string, imported: string | null][]> | undefined
  // the modules that import this module
  importers: ModuleRecord[] | undefined
  // the static graph has a module with top-level `await` or an external that loads with `import()`
  async: boolean
  // like a deferred import, a module without top-level `await` can stay lazy
  // after the async modules of its graph run
  lazy: boolean
  // a lazy module that imports modules with side effects
  walk: boolean
  knownNames: boolean | undefined
  names: string[] | undefined
  ambiguousNames: Set<string> | undefined
  dynamicImports: Map<string, ImportTarget> | undefined
  private source: ModuleSource | undefined
  private position: LoaderModule['position']

  constructor(
    module: LoaderModule,
    private codeFile: string | undefined,
  ) {
    this.id = module.id
    this.url = module.url
    this.file = module.file === undefined ? module.id : module.file
    this.imports = module.imports
    this.targets = Array.from({ length: module.imports.length })
    this.namespaces = module.namespaces && new Set(module.namespaces)
    this.defer = module.defer && new Set(module.defer)
    this.exports = module.exports
    this.uses = module.uses
    this.sideEffects = module.sideEffects === true
    this.topLevelAwait = module.topLevelAwait === true
    this.commonjs = module.commonjs === true
    this.nodeMode = module.nodeMode === true
    this.reexportOnly = module.reexportOnly === true
    this.hoistedMocks = module.hoistedMocks === true
    this.exportsEnd = module.exportsEnd
    this.mocks = module.mocks
    this.requireActual = module.requireActual
    this.requireMock = module.requireMock
    this.reexports = groupReexports(module.exports)
    this.importers = undefined
    this.async = this.topLevelAwait
    this.lazy = false
    this.walk = false
    this.knownNames = undefined
    this.names = undefined
    this.ambiguousNames = undefined
    this.dynamicImports = undefined
    this.source =
      module.code === undefined ? undefined : { code: module.code, sourceMap: module.sourceMap }
    this.position = module.position
  }

  // the name of the module in messages and as an importer
  get path(): string {
    return this.file || this.id
  }

  // a lazy module that never runs is never read
  getSource(): ModuleSource {
    if (!this.source) {
      const { codeFile, position } = this
      if (!codeFile || !position) {
        throw new Error(`[vitest] The code of "${this.id}" was not sent to the worker.`)
      }
      const [start, code, map] = position
      let sourceMap: string | undefined
      this.source = {
        code: readCode(codeFile, start, code),
        // only a stack trace or a debugger needs it
        get sourceMap() {
          return map ? (sourceMap ??= readCode(codeFile, start + code, map)) : undefined
        },
      }
    }
    return this.source
  }
}

function groupReexports(exports: LoaderExports | null): ModuleRecord['reexports'] {
  const from = exports?.from
  if (!from) {
    return undefined
  }
  const reexports = new Map<number, [string, string | null][]>()
  for (const name in from) {
    const [index, imported] = from[name]
    const names = reexports.get(index)
    if (names) {
      names.push([name, imported])
    } else {
      reexports.set(index, [[name, imported]])
    }
  }
  return reexports
}

export function isExternal(target: ImportTarget | undefined): target is LoaderExternal {
  return target !== undefined && 'externalize' in target
}

export function isReplaced(target: ImportTarget | undefined): target is LoaderReplaced {
  return target !== undefined && 'mocked' in target
}

export function isDeferred(target: ImportTarget | undefined): target is LoaderDeferred {
  return target !== undefined && 'deferred' in target
}

export function isError(target: ImportTarget | undefined): target is LoaderError {
  return target !== undefined && 'error' in target
}

// the index of the static import with the specifier
export function findImport(record: ModuleRecord, specifier: string): number | undefined {
  const imports = record.imports
  let deferred: number | undefined
  for (let index = 0; index < imports.length; index++) {
    if (imports[index][0] === specifier) {
      if (!record.defer?.has(index)) {
        return index
      }
      deferred = index
    }
  }
  return deferred
}
