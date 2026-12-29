import type { RandomTapeRecord, RandomTapeStream } from '@vitest/utils/random-tape'
import { getPathKey, getStreamIndexes, samePath, sharePathKey } from './candidate'
import { hasSameParts } from './parts'

// A fork that is not the same in the input, in the candidate and in the run of the candidate.
export interface ForkDifference {
  // the record of the input
  previous?: RandomTapeRecord
  // the fork of the candidate
  stream?: RandomTapeStream
  // the record of the run
  next?: RandomTapeRecord
}

export interface RunRecords {
  records: RandomTapeRecord[]
  differences: ForkDifference[]
  // the run read the forks of the input, in the same order
  sameForks: boolean
}

// The records of a run with the zeros. A fork that the run read as in the input keeps the record
// of the input, so the search does work only for the forks in `differences`.
export function readRun(
  input: RandomTapeRecord[],
  candidate: RandomTapeStream[],
  result: RandomTapeRecord[],
): RunRecords {
  const records: RandomTapeRecord[] = []
  const differences: ForkDifference[] = []
  // most runs read the forks in the order of the input, and then no fork needs a lookup
  let position = 0
  let read: Uint8Array | undefined
  for (const record of result) {
    let index: number | undefined = position
    if (index >= input.length || !samePath(record.path, input[index].path)) {
      read ??= new Uint8Array(input.length).fill(1, 0, position)
      index = getStreamIndexes(input).get(getPathKey(record.path))
    }
    if (index === undefined) {
      const next = withZeros(record)
      records.push(next)
      differences.push({ next })
      continue
    }
    if (read) {
      read[index] = 1
    }
    position = index + 1
    const previous = input[index]
    const stream = candidate[index]
    const same = isSameRecord(previous, record)
    const next = same ? previous : withZeros(record)
    records.push(next)
    if (!same) {
      sharePathKey(previous.path, next.path)
    }
    if (!same || stream !== previous) {
      differences.push({ previous, stream, next })
    }
  }
  for (let index = read ? 0 : position; index < input.length; index++) {
    if (!read?.[index]) {
      differences.push({ previous: input[index], stream: candidate[index] })
    }
  }
  return { records, differences, sameForks: !read && position === input.length }
}

// `record` does not have the zeros at the end of its values, and `previous` has them
function isSameRecord(previous: RandomTapeRecord, record: RandomTapeRecord): boolean {
  const values = record.values
  const previousValues = previous.values
  if (record.length !== previous.length || previousValues.length !== record.length) {
    return false
  }
  for (let i = 0; i < values.length; i++) {
    if (values[i] !== previousValues[i]) {
      return false
    }
  }
  for (let i = values.length; i < previousValues.length; i++) {
    if (previousValues[i] !== 0) {
      return false
    }
  }
  return hasSameSteps(previous.steps, record.steps) && hasSameParts(previous, record)
}

function hasSameSteps(
  a: readonly (readonly number[])[] | undefined,
  b: readonly (readonly number[])[] | undefined,
): boolean {
  if (!a || !b) {
    return a === b
  }
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    const draw = a[i]
    const other = b[i]
    if (draw.length !== other.length) {
      return false
    }
    for (let j = 0; j < draw.length; j++) {
      if (draw[j] !== other[j]) {
        return false
      }
    }
  }
  return true
}

// A record leaves out the zeros at the end. The search needs them, because the count of reads is
// a part of the size of an input, and a run must not read more values than its input has.
export function withZeros(record: RandomTapeRecord): RandomTapeRecord {
  if (record.values.length >= record.length) {
    return record
  }
  const values = record.values.slice()
  for (let i = values.length; i < record.length; i++) {
    values.push(0)
  }
  return { ...record, values }
}

/**
 * Shortlex order of the forks that are not the same: fewer values first, then smaller values.
 */
export function compareForks(
  forks: { previous?: RandomTapeStream; next?: RandomTapeStream }[],
): number {
  let sizeDifference = 0
  for (const { previous, next } of forks) {
    sizeDifference += countForkValues(next) - countForkValues(previous)
  }
  if (sizeDifference) {
    return sizeDifference
  }
  // the first fork in the order of the paths that is not the same decides
  let firstKey: string | undefined
  let result = 0
  for (const { previous, next } of forks) {
    const fork = next ?? previous
    if (!fork || next === previous) {
      continue
    }
    const key = getPathKey(fork.path)
    if (firstKey !== undefined && key >= firstKey) {
      continue
    }
    const values = next?.values ?? []
    const previousValues = previous?.values ?? []
    let difference = values.length - previousValues.length
    for (let i = 0; !difference && i < values.length; i++) {
      difference = values[i] - previousValues[i]
    }
    if (difference) {
      firstKey = key
      result = difference
    }
  }
  return result
}

function countForkValues(stream: RandomTapeStream | undefined): number {
  return stream ? (stream.length ?? stream.values.length) : 0
}
