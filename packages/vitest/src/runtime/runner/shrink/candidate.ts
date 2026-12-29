import type { RandomTapeRecord, RandomTapeStream } from '@vitest/utils/random-tape'

// A part of the values of a candidate: values of the record, zeros, or one new value.
export type Segment = { start: number; end: number } | { zeros: number } | { value: number }

export interface Range {
  start: number
  end: number
}

// The new values of one fork in a try, as segments of the values of `record`, and the steps of
// its draws if they change. Without segments, the fork keeps its values.
export interface Change {
  path: readonly string[]
  record: RandomTapeRecord
  segments?: Segment[]
  steps?: (readonly number[])[]
}

export function remove(record: RandomTapeRecord, start: number, end: number): Segment[] {
  return [
    { start: 0, end: start },
    { start: end, end: record.values.length },
  ]
}

// the values without `[start, end)`, and a 0 in front of the value at `stopIndex`
export function removeAndStop(
  record: RandomTapeRecord,
  start: number,
  end: number,
  stopIndex: number,
): Segment[] {
  const stop = Math.max(stopIndex, end)
  return [
    { start: 0, end: start },
    { start: end, end: stop },
    { zeros: 1 },
    { start: stop, end: record.values.length },
  ]
}

export function setValue(record: RandomTapeRecord, index: number, value: number): Segment[] {
  return [{ start: 0, end: index }, { value }, { start: index + 1, end: record.values.length }]
}

// the values of `[start, end)` that no draw read become zeros
export function zerosOutsideFixed(record: RandomTapeRecord, start: number, end: number): Segment[] {
  const segments: Segment[] = [{ start: 0, end: start }]
  let from = start
  // the ranges are in the order of their first value
  for (const range of record.fixed) {
    if (range.start >= end) {
      break
    }
    if (range.end <= from) {
      continue
    }
    if (range.start > from) {
      segments.push({ zeros: range.start - from })
    }
    const kept = Math.max(range.start, from)
    from = Math.min(range.end, end)
    segments.push({ start: kept, end: from })
  }
  if (from < end) {
    segments.push({ zeros: end - from })
  }
  segments.push({ start: end, end: record.values.length })
  return segments
}

export function buildValues(record: RandomTapeRecord, segments: Segment[]): number[] {
  const { values } = record
  let result: number[] | undefined
  for (const segment of segments) {
    if ('zeros' in segment) {
      result ??= []
      for (let i = 0; i < segment.zeros; i++) {
        result.push(0)
      }
    } else if ('value' in segment) {
      result ??= []
      result.push(segment.value)
    } else {
      const start = Math.max(segment.start, 0)
      const end = Math.min(segment.end, values.length)
      // a copy of a long range is faster as one call
      if (!result) {
        result = values.slice(start, end)
      } else if (end - start > 64) {
        result = result.concat(values.slice(start, end))
      } else {
        for (let i = start; i < end; i++) {
          result.push(values[i])
        }
      }
    }
  }
  return result ?? []
}

export function countSegments(stream: RandomTapeStream, segments: Segment[]): number {
  const length = stream.values.length
  let count = 0
  for (const segment of segments) {
    if ('zeros' in segment) {
      count += segment.zeros
    } else if ('value' in segment) {
      count++
    } else {
      count += Math.max(0, Math.min(segment.end, length) - Math.max(segment.start, 0))
    }
  }
  return count
}

const pathKeys = new WeakMap<readonly string[], string>()

export function getPathKey(path: readonly string[]): string {
  let key = pathKeys.get(path)
  if (key === undefined) {
    key = JSON.stringify(path)
    pathKeys.set(path, key)
  }
  return key
}

// `to` is the path of the same fork as `from`
export function sharePathKey(from: readonly string[], to: readonly string[]): void {
  pathKeys.set(to, getPathKey(from))
}

const streamIndexes = new WeakMap<RandomTapeStream[], Map<string, number>>()

export function getStreamIndexes(streams: RandomTapeStream[]): Map<string, number> {
  let indexes = streamIndexes.get(streams)
  if (!indexes) {
    indexes = new Map()
    for (let i = 0; i < streams.length; i++) {
      const key = getPathKey(streams[i].path)
      if (!indexes.has(key)) {
        indexes.set(key, i)
      }
    }
    streamIndexes.set(streams, indexes)
  }
  return indexes
}

// `to` has the forks of `from` in the same order
export function shareStreamIndexes(from: RandomTapeStream[], to: RandomTapeStream[]): void {
  streamIndexes.set(to, getStreamIndexes(from))
}

export function findStream<T extends RandomTapeStream>(
  streams: T[],
  path: readonly string[],
): T | undefined {
  const index = getStreamIndexes(streams).get(getPathKey(path))
  return index === undefined ? undefined : streams[index]
}

export function samePath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}
