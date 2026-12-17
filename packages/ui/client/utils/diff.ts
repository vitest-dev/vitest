import {
  DIFF_DELETE,
  DIFF_EQUAL,
  DIFF_INSERT,
  diffLinesRaw,
  diffStringsRaw,
} from '@vitest/utils/diff'

interface DiffLine {
  kind: 'expected' | 'received' | 'common'
  before?: number
  after?: number
  text: string
  parts?: { text: string; changed: boolean }[]
}

type DiffRow = [DiffLine] | [DiffLine | undefined, DiffLine | undefined]

function highlightChanges(expected: DiffLine, received: DiffLine) {
  // Bound character comparisons on long lines such as minified snapshots.
  if (expected.text.length + received.text.length > 1024) {
    return
  }
  const [changes] = diffStringsRaw(expected.text, received.text, true)
  if (!changes.some((change) => change[0] === DIFF_EQUAL)) {
    return
  }
  // Don't split a UTF-16 surrogate pair across two DOM nodes.
  if (changes.some((change) => /[\uD800-\uDBFF]$/.test(change[1]))) {
    return
  }
  expected.parts = []
  received.parts = []
  for (const change of changes) {
    const part = { text: change[1], changed: change[0] !== DIFF_EQUAL }
    if (change[0] !== DIFF_INSERT) {
      expected.parts.push(part)
    }
    if (change[0] !== DIFF_DELETE) {
      received.parts.push(part)
    }
  }
}

export function compareValues(expected: string, received: string) {
  // Large inputs already have a formatted diff from the runner.
  if (expected === received || expected.length + received.length > 100_000) {
    return
  }
  const a = expected === '' ? [] : expected.split('\n')
  const b = received === '' ? [] : received.split('\n')
  if (a.length + b.length > 2000) {
    return
  }
  const [changes] = diffLinesRaw(a, b)
  const unified: DiffRow[] = []
  const split: DiffRow[] = []
  let before = 0
  let after = 0
  let nextPair = 0
  for (const change of changes) {
    const op = change[0]
    const line: DiffLine = {
      kind: op === DIFF_DELETE ? 'expected' : op === DIFF_INSERT ? 'received' : 'common',
      before: op === DIFF_INSERT ? undefined : ++before,
      after: op === DIFF_DELETE ? undefined : ++after,
      text:
        op === DIFF_EQUAL
          ? change[1]
          : change[1]
              .replaceAll('\r', '␍')
              .replace(/[ \t]+$/, (spaces) => spaces.replaceAll(' ', '·').replaceAll('\t', '⇥')),
    }
    unified.push([line])
    if (op === DIFF_EQUAL) {
      split.push([line, line])
      nextPair = split.length
    } else if (op === DIFF_DELETE) {
      split.push([line, undefined])
    } else {
      // diffLinesRaw emits deletions before insertions in each changed block.
      const left = split[nextPair]?.[0]
      if (left) {
        highlightChanges(left, line)
        split[nextPair] = [left, line]
      } else {
        split.push([undefined, line])
      }
      nextPair++
    }
  }
  return { unified, split }
}

export function foldContext(rows: DiffRow[], context: number, expanded: Set<number>) {
  const visible: (DiffRow | { start: number; count: number })[] = []
  let i = 0
  while (i < rows.length) {
    if (rows[i][0]?.kind !== 'common') {
      visible.push(rows[i++])
      continue
    }
    const start = i
    while (rows[i]?.[0]?.kind === 'common') {
      i++
    }
    const from = start === 0 ? start : start + context
    const to = i === rows.length ? i : i - context
    const first = rows[from]?.[0]?.before
    if (to > from && first != null && !expanded.has(first)) {
      visible.push(
        ...rows.slice(start, from),
        { start: first, count: to - from },
        ...rows.slice(to, i),
      )
    } else {
      visible.push(...rows.slice(start, i))
    }
  }
  return visible
}
