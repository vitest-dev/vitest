import type { LoaderUses } from '../../../types/moduleLoader'

export interface StatementUses {
  start: number
  end: number
  pure: boolean
  declares: string[]
  eager: Set<string>
  deferred: Set<string>
}

// the statements are in source order
export function findStatement(
  statements: StatementUses[],
  offset: number,
): StatementUses | undefined {
  let low = 0
  let high = statements.length - 1
  while (low <= high) {
    const middle = (low + high) >>> 1
    const statement = statements[middle]
    if (offset < statement.start) {
      high = middle - 1
    } else if (offset >= statement.end) {
      low = middle + 1
    } else {
      return statement
    }
  }
}

// a declaration without side effects reads the bindings of its functions only if
// other code uses the declared binding, every other read happens when the module runs
export function getModuleUses(
  statements: StatementUses[],
  exportLocals: Map<string, string>,
): LoaderUses {
  const always: string[] = []
  const bindings = new Map<string, Set<string>>()
  for (const statement of statements) {
    always.push(...statement.eager)
    if (!statement.pure || !statement.declares.length) {
      always.push(...statement.deferred)
      continue
    }
    for (const name of statement.declares) {
      let uses = bindings.get(name)
      if (!uses) {
        uses = new Set()
        bindings.set(name, uses)
      }
      for (const use of statement.deferred) {
        uses.add(use)
      }
    }
  }
  // the module loader needs only the imports, a read of a local binding leads to them
  // a binding of the first walk is read when the module runs, the next walks do not visit it again
  const visits = new Map<string, number>()
  let walk = 0
  const findImports = (starts: Iterable<string>, skip?: Set<string>): Set<string> => {
    const imports = new Set<string>()
    const stack = [...starts]
    while (stack.length) {
      const use = stack.pop()!
      if (isImportUse(use)) {
        if (!skip?.has(use)) {
          imports.add(use)
        }
        continue
      }
      const visit = visits.get(use)
      if (visit !== 0 && visit !== walk) {
        visits.set(use, walk)
        const next = bindings.get(use)
        if (next) {
          stack.push(...next)
        }
      }
    }
    return imports
  }
  const alwaysImports = findImports(always)
  const uses: LoaderUses = { always: [...alwaysImports] }
  for (const [name, local] of exportLocals) {
    walk++
    const imports = findImports([local], alwaysImports)
    if (imports.size) {
      ;(uses.exports ??= Object.create(null) as Record<string, string[]>)[name] = [...imports]
    }
  }
  return uses
}

// `2:name` or `2*`, a local binding does not start with a digit
function isImportUse(use: string): boolean {
  const code = use.charCodeAt(0)
  return code >= 48 && code <= 57
}
