import type {
  RandomDrawRange,
  RandomSpan,
  RandomSpanLink,
  RandomTapeRecord,
} from '@vitest/utils/random-tape'
import type { Change, Range, Segment } from './candidate'
import { ITEM_LABEL } from '@vitest/utils/random-source'
import { findStream, getPathKey, samePath } from './candidate'

// A part that has only the values of a draw is not a place for a change. A draw that read only
// other forks has no values of its own.
function isDrawPart(stream: RandomTapeRecord, part: Range): boolean {
  return (
    stream.fixed.some((range) => range.start <= part.start && part.end <= range.end) ||
    (part.start === part.end &&
      stream.draws.some((draw) => draw.start === part.start && draw.end === part.end))
  )
}

export interface Part extends Range {
  label: string
  depth: number
  links?: RandomSpanLink[]
}

interface ItemIndex {
  // the spans of each depth are in the order of their values
  spansByDepth: Map<number, RandomSpan[]>
  // the first item with a depth and an end
  lastItems: Map<string, RandomSpan>
}

const itemIndexes = new WeakMap<RandomTapeRecord, ItemIndex>()
const spansBySize = new WeakMap<RandomTapeRecord, Part[]>()
const nestedPairs = new WeakMap<RandomTapeRecord, { outer: RandomSpan; inner: RandomSpan }[]>()

// the largest parts first, each range once with its outer level
export function getSpansBySize(stream: RandomTapeRecord): Part[] {
  let result = spansBySize.get(stream)
  if (!result) {
    const parts = new Map<string, Part>()
    for (const { label, start, end, depth, links } of stream.spans) {
      if (isDrawPart(stream, { start, end })) {
        continue
      }
      const clampedEnd = Math.min(end, stream.values.length)
      const key = links ? `${start}:${clampedEnd}:${getLinksKey(links)}` : `${start}:${clampedEnd}`
      const existing = parts.get(key)
      if ((clampedEnd > start || links) && (!existing || depth < existing.depth)) {
        parts.set(key, { label, start, end: clampedEnd, depth, links })
      }
    }
    result = [...parts.values()].sort((a, b) => totalSize(b) - totalSize(a) || a.start - b.start)
    spansBySize.set(stream, result)
  }
  return result
}

function getLinksKey(links: RandomSpanLink[]): string {
  return links.map((link) => `${JSON.stringify(link.path)}${link.start}:${link.end}`).join()
}

// the parts that directly follow `part` at the same level
export function getNextParts(stream: RandomTapeRecord, part: Part): Part[] {
  const partsByStart = new Map<number, Part>()
  for (const { label, start, end, depth, links } of stream.spans) {
    if (depth === part.depth && start >= part.end) {
      partsByStart.set(start, {
        label,
        start,
        end: Math.min(end, stream.values.length),
        depth,
        links,
      })
    }
  }
  const parts: Part[] = []
  let next = partsByStart.get(part.end)
  while (next && next.end > (parts.at(-1)?.end ?? part.end)) {
    parts.push(next)
    next = partsByStart.get(next.end)
  }
  return parts
}

// a part and a smaller part with the same label inside it, the largest difference first
export function getNestedPairs(
  stream: RandomTapeRecord,
): { outer: RandomSpan; inner: RandomSpan }[] {
  let pairs = nestedPairs.get(stream)
  if (!pairs) {
    pairs = []
    const spans = stream.spans
      .filter((span) => span.start < stream.values.length && !isDrawPart(stream, span))
      .sort((a, b) => a.start - b.start || size(b) - size(a))
    for (let i = 0; i < spans.length; i++) {
      const outer = spans[i]
      for (let j = i + 1; j < spans.length && spans[j].start < outer.end; j++) {
        const inner = spans[j]
        if (
          inner.label === outer.label &&
          inner.depth > outer.depth &&
          inner.end <= outer.end &&
          totalSize(inner) < totalSize(outer)
        ) {
          pairs.push({ outer, inner })
        }
      }
    }
    pairs.sort(
      (a, b) =>
        totalSize(b.outer) - totalSize(b.inner) - (totalSize(a.outer) - totalSize(a.inner)) ||
        a.outer.start - b.outer.start,
    )
    nestedPairs.set(stream, pairs)
  }
  return pairs
}

// The values of each fork after a change of the parts: in the fork of the parts, and in the forks
// that the parts read. The parts are next to each other. A fork without a change is left out.
// `kept` gives the range of each fork whose draws stay, or 'keep' for all of them. The steps of the
// other draws of the parts are removed, so that each draw that stays keeps its steps.
export function changeParts(
  input: RandomTapeRecord[],
  stream: RandomTapeRecord,
  parts: Part[],
  change: (record: RandomTapeRecord, start: number, end: number) => Segment[],
  kept: 'keep' | ((path: readonly string[]) => Range | undefined),
): Change[] {
  const ranges = new Map<string, RandomSpanLink>([
    [
      getPathKey(stream.path),
      { path: stream.path, start: parts[0].start, end: parts[parts.length - 1].end },
    ],
  ])
  for (const part of parts) {
    for (const link of part.links ?? []) {
      const key = getPathKey(link.path)
      const range = ranges.get(key)
      if (range) {
        range.start = Math.min(range.start, link.start)
        range.end = Math.max(range.end, link.end)
      } else {
        ranges.set(key, { ...link })
      }
    }
  }
  return [...ranges.values()].flatMap(({ path, start, end }): Change[] => {
    const record = findStream(input, path)
    if (!record) {
      return []
    }
    const segments = change(record, start, end)
    if (kept === 'keep' || !record.steps) {
      return [{ path, record, segments }]
    }
    const range = kept(path)
    const steps = record.steps.filter((_, i) => {
      const draw = record.draws[i].start
      return draw < start || draw >= end || (range && range.start <= draw && draw < range.end)
    })
    return [{ path, record, segments, steps }]
  })
}

// the values of a part in its fork and in the forks that it read
function totalSize(part: Range & { links?: RandomSpanLink[] }): number {
  return (part.links ?? []).reduce((sum, link) => sum + size(link), size(part))
}

// a smaller input with the same parts keeps the lists, so that the search does not sort the parts
// again after each change of a value
export function shareSpanLists(previous: RandomTapeRecord, next: RandomTapeRecord): void {
  const bySize = spansBySize.get(previous)
  const pairs = nestedPairs.get(previous)
  const items = itemIndexes.get(previous)
  if ((!bySize && !pairs && !items) || !hasSameSpans(previous, next)) {
    return
  }
  if (items) {
    itemIndexes.set(next, items)
  }
  if (bySize) {
    spansBySize.set(next, bySize)
  }
  if (pairs) {
    nestedPairs.set(next, pairs)
  }
}

function hasSameSpans(a: RandomTapeRecord, b: RandomTapeRecord): boolean {
  return a.values.length === b.values.length && hasSameParts(a, b)
}

// the spans and the draws of the records are the same
export function hasSameParts(a: RandomTapeRecord, b: RandomTapeRecord): boolean {
  const spans = a.spans
  const otherSpans = b.spans
  if (
    spans.length !== otherSpans.length ||
    !hasSameRanges(a.draws, b.draws) ||
    !hasSameRanges(a.fixed, b.fixed)
  ) {
    return false
  }
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]
    const other = otherSpans[i]
    if (
      span.start !== other.start ||
      span.end !== other.end ||
      span.depth !== other.depth ||
      span.label !== other.label ||
      !hasSameLinks(span.links, other.links)
    ) {
      return false
    }
  }
  return true
}

function hasSameRanges(a: RandomDrawRange[], b: RandomDrawRange[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i].start !== b[i].start || a[i].end !== b[i].end) {
      return false
    }
  }
  return true
}

function hasSameLinks(a: RandomSpanLink[] | undefined, b: RandomSpanLink[] | undefined): boolean {
  if (!a || !b) {
    return a === b
  }
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i].start !== b[i].start || a[i].end !== b[i].end || !samePath(a[i].path, b[i].path)) {
      return false
    }
  }
  return true
}

function size(range: Range): number {
  return range.end - range.start
}

// A `many` with `max` items has no stop value, so after the removal of an item it reads one more
// value after its last item. A raw 0 stops it. An array with fewer items ends with its stop: a
// part of one value that read no other fork.
export function getStopIndex(stream: RandomTapeRecord, part: Part): number | undefined {
  if (part.label !== ITEM_LABEL) {
    return
  }
  const { spansByDepth, lastItems } = getItemIndex(stream)
  const many = findOuterSpan(spansByDepth.get(part.depth - 1), part)
  const last = many && lastItems.get(`${part.depth}:${many.end}`)
  if (last && (last.links || last.end - last.start > 1)) {
    return Math.min(many.end, stream.values.length)
  }
}

function getItemIndex(stream: RandomTapeRecord): ItemIndex {
  let index = itemIndexes.get(stream)
  if (!index) {
    index = { spansByDepth: new Map(), lastItems: new Map() }
    for (const span of stream.spans) {
      const spans = index.spansByDepth.get(span.depth)
      if (spans) {
        spans.push(span)
      } else {
        index.spansByDepth.set(span.depth, [span])
      }
      const key = `${span.depth}:${span.end}`
      if (span.label === ITEM_LABEL && !index.lastItems.has(key)) {
        index.lastItems.set(key, span)
      }
    }
    itemIndexes.set(stream, index)
  }
  return index
}

// the first span that contains the range
function findOuterSpan(spans: RandomSpan[] | undefined, range: Range): RandomSpan | undefined {
  if (!spans) {
    return
  }
  let low = 0
  let high = spans.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (spans[middle].end >= range.end) {
      high = middle
    } else {
      low = middle + 1
    }
  }
  const span = spans[low]
  return span && span.start <= range.start ? span : undefined
}
