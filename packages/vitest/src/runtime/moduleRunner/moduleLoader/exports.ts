import { isDeferred, isExternal, ModuleRecord } from './record'

const AMBIGUOUS = '\0ambiguous'
const CIRCULAR = '\0circular'

export interface ExportConflict {
  // the module with the line that imports the module with the conflict
  record: ModuleRecord
  // the index of that import
  index: number
  // the name in that line, `null` for `export *`
  imported: string | null
  // the name that two `export *` give in the module with the conflict
  name: string
}

function getStarSource(record: ModuleRecord, index: number): ModuleRecord | undefined {
  const target = record.targets[index]
  return target instanceof ModuleRecord ? target : undefined
}

/**
 * The names of `export *` are known without evaluation if every source is
 * an inlined module with known names.
 */
export function hasKnownNames(record: ModuleRecord, visiting?: Set<ModuleRecord>): boolean {
  if (record.knownNames !== undefined) {
    return record.knownNames
  }
  const exports = record.exports
  if (!exports) {
    return (record.knownNames = false)
  }
  if (!exports.star.length) {
    return (record.knownNames = true)
  }
  if (visiting?.has(record)) {
    return false
  }
  visiting ??= new Set()
  visiting.add(record)
  let known = true
  for (const index of exports.star) {
    const source = getStarSource(record, index)
    if (!source || !hasKnownNames(source, visiting)) {
      known = false
      break
    }
  }
  visiting.delete(record)
  return (record.knownNames = known)
}

/**
 * The names of a module with known names, in the order of the keys of a module namespace.
 */
export function getNames(record: ModuleRecord): string[] {
  if (record.names) {
    return record.names
  }
  const exports = record.exports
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
  for (let position = 0; position < exports.star.length; position++) {
    const source = getStarSource(record, exports.star[position])
    if (!source) {
      continue
    }
    const sourceNames = getNames(source)
    for (let nameIndex = 0; nameIndex < sourceNames.length; nameIndex++) {
      const name = sourceNames[nameIndex]
      if (
        name === 'default' ||
        ambiguous.has(name) ||
        (getOrigin(source, name) && resolveExport(source, name, new Set()) === CIRCULAR)
      ) {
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
      const first = findStarSourceBefore(record, position, name)
      if (first && first !== source && !isSameBinding(first, source, name)) {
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

// the first of the `export *` sources before `end` that exports the name
function findStarSourceBefore(
  record: ModuleRecord,
  end: number,
  name: string,
): ModuleRecord | undefined {
  const star = record.exports!.star
  for (let position = 0; position < end; position++) {
    const source = getStarSource(record, star[position])
    if (source && includesSorted(getNames(source), name)) {
      return source
    }
  }
  return undefined
}

/**
 * The index of the import of the first `export *` whose module exports the name,
 * for a module with known names.
 */
export function findStarSource(record: ModuleRecord, name: string): number | undefined {
  const star = record.exports?.star
  if (!star) {
    return undefined
  }
  for (let position = 0; position < star.length; position++) {
    const source = getStarSource(record, star[position])
    if (source && includesSorted(getNames(source), name) && !isCircularStar(record, source, name)) {
      return star[position]
    }
  }
  return undefined
}

/**
 * The source of `export *` only re-exports the name from the module with the `export *`,
 * so another source has to give it.
 */
export function isCircularStar(record: ModuleRecord, source: ModuleRecord, name: string): boolean {
  const exports = source.exports
  if (
    !exports ||
    !canReexport(source, record) ||
    (includesSorted(exports.names, name) && !getOrigin(source, name))
  ) {
    return false
  }
  return resolveExport(source, name, new Set([getBindingKey(record, name)])) === CIRCULAR
}

// the modules that each module re-exports from, also through other modules
const reexportedModules = new WeakMap<ModuleRecord, Set<ModuleRecord>>()

function canReexport(source: ModuleRecord, record: ModuleRecord): boolean {
  let reexported = reexportedModules.get(source)
  if (!reexported) {
    reexported = new Set([source])
    let isFinal = true
    for (const { exports, reexports, targets } of reexported) {
      for (const index of [...(exports?.star ?? []), ...(reexports?.keys() ?? [])]) {
        const target = targets[index]
        if (target instanceof ModuleRecord) {
          reexported.add(target)
        } else if (isDeferred(target)) {
          // the module can load later
          isFinal = false
        }
      }
    }
    if (isFinal) {
      reexportedModules.set(source, reexported)
    }
  }
  return reexported.has(record)
}

/**
 * The import that closes a cycle of re-exports, no module of the cycle declares the name.
 */
export function findCircularReexport(
  record: ModuleRecord,
  index: number,
  name: string,
  isMocked: (target: ModuleRecord, specifier: string) => boolean,
): ExportConflict | undefined {
  const next = (from: ModuleRecord, exported: string) => {
    const origin = getOrigin(from, exported)
    const source = origin && getStarSource(from, origin[0])
    return origin && source && origin[1] !== null && !isMocked(source, from.imports[origin[0]][0])
      ? { record: from, index: origin[0], imported: origin[1], name: origin[1], source }
      : undefined
  }
  const target = getStarSource(record, index)
  let step = target && next(target, name)
  // most of the names are declared in the module or one re-export away
  if (!step || !next(step.source, step.name)) {
    return undefined
  }
  const from = record.exports?.from
  const exported =
    from && Object.keys(from).find((key) => from[key][0] === index && from[key][1] === name)
  const visited = new Set<string>()
  if (exported === undefined) {
    visited.add(getBindingKey(target!, name))
  } else {
    visited.add(getBindingKey(record, exported))
    step = next(record, exported)
  }
  while (step) {
    const key = getBindingKey(step.source, step.name)
    if (visited.has(key)) {
      return step
    }
    visited.add(key)
    step = next(step.source, step.name)
  }
  return undefined
}

function getBindingKey(record: ModuleRecord, name: string): string {
  return `${record.id}\0${name}`
}

// the import that a re-export reads
function getOrigin(
  record: ModuleRecord,
  name: string,
): [index: number, imported: string | null] | undefined {
  const from = record.exports?.from
  return from && Object.hasOwn(from, name) ? from[name] : undefined
}

export function exportsName(record: ModuleRecord, name: string): boolean {
  return includesSorted(getNames(record), name)
}

// a name that an import of a module with known names cannot read
export function findExportProblem(
  record: ModuleRecord,
  name: string,
): 'missing' | 'ambiguous' | undefined {
  if (includesSorted(getNames(record), name)) {
    return undefined
  }
  return record.ambiguousNames?.has(name) ? 'ambiguous' : 'missing'
}

// the names that two `export *` give with different bindings, the module does not export them
export function getAmbiguousNames(record: ModuleRecord): Set<string> {
  getNames(record)
  return (record.ambiguousNames ??= new Set())
}

/**
 * Like V8, a conflict of two `export *` in a module that the name resolves through is
 * reported for that module, at the line that imports it.
 * `undefined` if the conflict is in `record` itself.
 */
export function findConflict(record: ModuleRecord, name: string): ExportConflict | undefined {
  const conflict = walkConflict(record, name, new Set())
  return typeof conflict === 'object' ? conflict : undefined
}

function canExport(source: ModuleRecord, name: string): boolean {
  return !source.names || includesSorted(source.names, name) || !!source.ambiguousNames?.has(name)
}

// `true` if the module itself has the conflict
function walkConflict(
  record: ModuleRecord,
  name: string,
  visiting: Set<ModuleRecord>,
): ExportConflict | boolean {
  const exports = record.exports
  if (!exports || visiting.has(record)) {
    return false
  }
  visiting.add(record)
  try {
    if (exports.names.includes(name)) {
      const origin =
        exports.from && Object.hasOwn(exports.from, name) ? exports.from[name] : undefined
      const source = origin && getStarSource(record, origin[0])
      if (!origin || origin[1] === null || !source) {
        return false
      }
      const imported = origin[1]
      const conflict = walkConflict(source, imported, visiting)
      return conflict === true ? { record, index: origin[0], imported, name: imported } : conflict
    }
    if (name === 'default') {
      return false
    }
    let found: string | undefined
    for (const index of exports.star) {
      const source = getStarSource(record, index)
      if (!source || !canExport(source, name)) {
        continue
      }
      const conflict = walkConflict(source, name, visiting)
      if (conflict === true) {
        return { record, index, imported: null, name }
      }
      if (conflict) {
        return conflict
      }
      const binding = resolveExport(source, name, new Set())
      if (binding === undefined || binding === CIRCULAR) {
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
function isSameBinding(a: ModuleRecord, b: ModuleRecord, name: string): boolean {
  return resolveExport(a, name, new Set()) === resolveExport(b, name, new Set())
}

// like ResolveExport of ECMA-262: the module and the name that declare the export
function resolveExport(
  record: ModuleRecord,
  name: string,
  visiting: Set<string>,
): string | undefined {
  const exports = record.exports
  if (!exports) {
    return undefined
  }
  const key = getBindingKey(record, name)
  if (visiting.has(key)) {
    return CIRCULAR
  }
  visiting.add(key)
  try {
    if (includesSorted(exports.names, name)) {
      const origin = getOrigin(record, name)
      return origin ? resolveOrigin(record, origin[0], origin[1], visiting) : key
    }
    if (name === 'default') {
      return undefined
    }
    let found: string | undefined
    let circular = false
    for (const index of exports.star) {
      const source = getStarSource(record, index)
      // the names of the sources are usually known, so only the sources of the name are searched
      if (!source || !canExport(source, name)) {
        continue
      }
      const binding = resolveExport(source, name, visiting)
      if (binding === undefined || binding === CIRCULAR) {
        circular ||= binding === CIRCULAR
        continue
      }
      if (binding === AMBIGUOUS || (found !== undefined && found !== binding)) {
        return AMBIGUOUS
      }
      found = binding
    }
    return found ?? (circular ? CIRCULAR : undefined)
  } finally {
    visiting.delete(key)
  }
}

function resolveOrigin(
  record: ModuleRecord,
  index: number,
  name: string | null,
  visiting: Set<string>,
): string {
  const target = record.targets[index]
  if (!(target instanceof ModuleRecord)) {
    const key = isExternal(target)
      ? target.externalize
      : isDeferred(target)
        ? target.deferred
        : record.imports[index][0]
    return `${key}\0${name ?? '*'}`
  }
  if (name === null) {
    return record.defer?.has(index) ? `${target.id}\0*defer` : `${target.id}\0*`
  }
  return resolveExport(target, name, visiting) ?? getBindingKey(target, name)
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
