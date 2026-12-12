import type { RandomTapeStream } from '@vitest/utils/random-tape'
import type { Change, Segment } from './candidate'
import { countSegments, findStream } from './candidate'

// The key of a candidate has 3 polynomial hashes. Each prime is below the square root of 2 ** 31,
// so each product is an int32. The hash of each start of the values of a record gives the hash of
// a segment without a read of its values, so a candidate that ran before costs the same for an
// input of any size. If 2 candidates get the same key, which is rare, the second one does not run.
const P1 = 46337
const P2 = 46327
const P3 = 46309
const B1 = 31337
const B2 = 27449
const B3 = 19991
// The parts of the hash of a fork are joined with other bases. With one base for both levels, a
// change of a count and a change of a value can give the same key.
const F1 = 12289
const F2 = 24593
const F3 = 6151
const powers1 = [1]
const powers2 = [1]
const powers3 = [1]
const zeros1 = [0]
const zeros2 = [0]
const zeros3 = [0]

function growTables(length: number): void {
  for (let i = powers1.length; i <= length; i++) {
    powers1.push((powers1[i - 1] * B1) % P1)
    powers2.push((powers2[i - 1] * B2) % P2)
    powers3.push((powers3[i - 1] * B3) % P3)
    // a value has the element `value + 1`, so that zeros change the hash
    zeros1.push((zeros1[i - 1] * B1 + 1) % P1)
    zeros2.push((zeros2[i - 1] * B2 + 1) % P2)
    zeros3.push((zeros3[i - 1] * B3 + 1) % P3)
  }
}

interface StreamHash {
  // the hash of the first `i` values
  prefix1: Uint16Array
  prefix2: Uint16Array
  prefix3: Uint16Array
  path1: number
  path2: number
  path3: number
}

const streamHashes = new WeakMap<RandomTapeStream, StreamHash>()

function getStreamHash(stream: RandomTapeStream, previous?: RandomTapeStream): StreamHash {
  let hash = streamHashes.get(stream)
  if (!hash) {
    const { values } = stream
    const length = values.length
    growTables(length + 1)
    const prefix1 = new Uint16Array(length + 1)
    const prefix2 = new Uint16Array(length + 1)
    const prefix3 = new Uint16Array(length + 1)
    let a = 0
    let b = 0
    let c = 0
    // Most smaller inputs are the last input with one other value. The hashes up to the first
    // other value are the hashes of `previous`.
    let same = 0
    const source = previous && streamHashes.get(previous)
    if (previous && source) {
      const previousValues = previous.values
      const end = Math.min(length, previousValues.length)
      while (same < end && values[same] === previousValues[same]) {
        same++
      }
      prefix1.set(source.prefix1.subarray(0, same + 1))
      prefix2.set(source.prefix2.subarray(0, same + 1))
      prefix3.set(source.prefix3.subarray(0, same + 1))
      a = prefix1[same]
      b = prefix2[same]
      c = prefix3[same]
    }
    for (let i = same; i < length; i++) {
      const value = values[i] >>> 0
      a = (a * B1 + (value % P1) + 1) % P1
      b = (b * B2 + (value % P2) + 1) % P2
      c = (c * B3 + (value % P3) + 1) % P3
      prefix1[i + 1] = a
      prefix2[i + 1] = b
      prefix3[i + 1] = c
    }
    let path1 = 0
    let path2 = 0
    let path3 = 0
    for (const label of stream.path) {
      path1 = (path1 * B1 + (label.length % P1) + 1) % P1
      path2 = (path2 * B2 + (label.length % P2) + 1) % P2
      path3 = (path3 * B3 + (label.length % P3) + 1) % P3
      for (let i = 0; i < label.length; i++) {
        const code = label.charCodeAt(i)
        path1 = (path1 * B1 + (code % P1)) % P1
        path2 = (path2 * B2 + (code % P2)) % P2
        path3 = (path3 * B3 + (code % P3)) % P3
      }
    }
    hash = { prefix1, prefix2, prefix3, path1: path1 + 1, path2: path2 + 1, path3: path3 + 1 }
    streamHashes.set(stream, hash)
  }
  return hash
}

// the state of the hash of one fork
let hash1 = 0
let hash2 = 0
let hash3 = 0

function addElements(element1: number, element2: number, element3: number): void {
  hash1 = (hash1 * F1 + element1) % P1
  hash2 = (hash2 * F2 + element2) % P2
  hash3 = (hash3 * F3 + element3) % P3
}

function addNumber(element: number): void {
  addElements(element % P1, element % P2, element % P3)
}

// adds the count and the hash of the values of the segments
function addSegments(stream: RandomTapeStream, segments: Segment[]): void {
  const { prefix1, prefix2, prefix3 } = getStreamHash(stream)
  const length = stream.values.length
  let part1 = 0
  let part2 = 0
  let part3 = 0
  let count = 0
  for (const segment of segments) {
    let size: number
    let segment1: number
    let segment2: number
    let segment3: number
    if ('zeros' in segment) {
      size = segment.zeros
      growTables(size)
      segment1 = zeros1[size]
      segment2 = zeros2[size]
      segment3 = zeros3[size]
    } else if ('value' in segment) {
      size = 1
      const value = segment.value >>> 0
      segment1 = ((value % P1) + 1) % P1
      segment2 = ((value % P2) + 1) % P2
      segment3 = ((value % P3) + 1) % P3
    } else {
      const start = Math.max(segment.start, 0)
      const end = Math.min(segment.end, length)
      if (end <= start) {
        continue
      }
      size = end - start
      segment1 = (prefix1[end] + P1 - ((prefix1[start] * powers1[size]) % P1)) % P1
      segment2 = (prefix2[end] + P2 - ((prefix2[start] * powers2[size]) % P2)) % P2
      segment3 = (prefix3[end] + P3 - ((prefix3[start] * powers3[size]) % P3)) % P3
    }
    part1 = (part1 * powers1[size] + segment1) % P1
    part2 = (part2 * powers2[size] + segment2) % P2
    part3 = (part3 * powers3[size] + segment3) % P3
    count += size
  }
  addNumber(count)
  addElements(part1, part2, part3)
}

export type Sums = [number, number, number]

const stepsHashes = new WeakMap<readonly (readonly number[])[], Sums | null>()

// The hash of the steps without the draws without steps at the end, or null if no draw has steps.
// Most candidates keep the steps of the fork, so the hash of a list of steps is kept.
function getStepsHash(steps: readonly (readonly number[])[] | undefined): Sums | null {
  if (!steps) {
    return null
  }
  let hash = stepsHashes.get(steps)
  if (hash === undefined) {
    let draws = steps.length
    while (draws > 0 && !steps[draws - 1].length) {
      draws--
    }
    let a = draws % P1
    let b = draws % P2
    let c = draws % P3
    for (let i = 0; i < draws; i++) {
      const draw = steps[i]
      a = (a * F1 + (draw.length % P1)) % P1
      b = (b * F2 + (draw.length % P2)) % P2
      c = (c * F3 + (draw.length % P3)) % P3
      for (let j = 0; j < draw.length; j++) {
        const step = draw[j]
        a = (a * F1 + (step % P1)) % P1
        b = (b * F2 + (step % P2)) % P2
        c = (c * F3 + (step % P3)) % P3
      }
    }
    hash = draws ? [a, b, c] : null
    stepsHashes.set(steps, hash)
  }
  return hash
}

// Sets `hash*` to the hash of a fork with the values of the segments, or with the values of the
// stream. A fork without values and without steps has the hash 0, as a fork that is not there.
function hashFork(
  source: RandomTapeStream,
  segments: Segment[] | undefined,
  steps: readonly (readonly number[])[] | undefined,
): void {
  hash1 = 0
  hash2 = 0
  hash3 = 0
  const stepsHash = getStepsHash(steps)
  if (!stepsHash && !(segments ? countSegments(source, segments) : source.values.length)) {
    return
  }
  const { path1, path2, path3, prefix1, prefix2, prefix3 } = getStreamHash(source)
  if (segments) {
    addSegments(source, segments)
  } else {
    const length = source.values.length
    addNumber(length)
    addElements(prefix1[length], prefix2[length], prefix3[length])
  }
  if (stepsHash) {
    addElements(stepsHash[0], stepsHash[1], stepsHash[2])
  }
  // the multiplier of the path makes the sum of the forks different if 2 forks swap their values
  hash1 = (hash1 * path1) % P1
  hash2 = (hash2 * path2) % P2
  hash3 = (hash3 * path3) % P3
}

const forkHashes = new WeakMap<RandomTapeStream, Sums>()

function getForkHash(stream: RandomTapeStream): Sums {
  let hash = forkHashes.get(stream)
  if (!hash) {
    hashFork(stream, undefined, stream.steps)
    hash = [hash1, hash2, hash3]
    forkHashes.set(stream, hash)
  }
  return hash
}

// the sum of the hashes of the forks, so a change of one fork does not read the other forks
export function getSums(streams: RandomTapeStream[]): Sums {
  let sum1 = 0
  let sum2 = 0
  let sum3 = 0
  for (const stream of streams) {
    const hash = getForkHash(stream)
    sum1 = (sum1 + hash[0]) % P1
    sum2 = (sum2 + hash[1]) % P2
    sum3 = (sum3 + hash[2]) % P3
  }
  return [sum1, sum2, sum3]
}

// the sums of streams that have the fork `next` in the place of the fork `previous`
export function replaceForks(
  sums: Sums,
  forks: { previous?: RandomTapeStream; next?: RandomTapeStream }[],
): Sums {
  let [sum1, sum2, sum3] = sums
  for (const { previous, next } of forks) {
    if (previous === next) {
      continue
    }
    if (previous) {
      const hash = getForkHash(previous)
      sum1 = (sum1 + P1 - hash[0]) % P1
      sum2 = (sum2 + P2 - hash[1]) % P2
      sum3 = (sum3 + P3 - hash[2]) % P3
    }
    if (next) {
      // the hashes of `next` start with the hashes of `previous`
      getStreamHash(next, previous)
      const hash = getForkHash(next)
      sum1 = (sum1 + hash[0]) % P1
      sum2 = (sum2 + hash[1]) % P2
      sum3 = (sum3 + hash[2]) % P3
    }
  }
  return [sum1, sum2, sum3]
}

// The key of the candidate that the changes make from the streams, whose sums are `sums`.
export function getKey(streams: RandomTapeStream[], sums: Sums, changes: Change[]): number {
  let [sum1, sum2, sum3] = sums
  for (const change of changes) {
    const stream = findStream(streams, change.path)
    if (!stream) {
      continue
    }
    const previous = getForkHash(stream)
    hashFork(
      change.segments ? change.record : stream,
      change.segments,
      change.steps ?? stream.steps,
    )
    sum1 = (sum1 + P1 - previous[0] + hash1) % P1
    sum2 = (sum2 + P2 - previous[1] + hash2) % P2
    sum3 = (sum3 + P3 - previous[2] + hash3) % P3
  }
  return (sum1 * P2 + sum2) * P3 + sum3
}
