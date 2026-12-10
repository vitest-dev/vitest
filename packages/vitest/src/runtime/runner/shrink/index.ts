import type { RandomDrawRange, RandomTapeRecord, RandomTapeStream } from '@vitest/utils/random-tape'
import type { Change, Range, Segment } from './candidate'
import type { Part } from './parts'
import { createRandomSource, deriveSeed } from '@vitest/utils/random-source'
import {
  buildValues,
  findStream,
  getPathKey,
  getStreamIndexes,
  remove,
  removeAndStop,
  samePath,
  setValue,
  shareStreamIndexes,
  zerosOutsideFixed,
} from './candidate'
import { getKey, getSums } from './key'
import {
  changeParts,
  getNestedPairs,
  getNextParts,
  getSpansBySize,
  getStopIndex,
  shareSpanLists,
} from './parts'

export interface ShrinkOptions {
  /**
   * The time when shrinking stops, in the time of `now`.
   */
  deadline: number
  now: () => number
  maxRuns?: number
  /**
   * Shrinking stops after this count of runs in a row without a smaller input. The count grows
   * during the search, so that each loop through the passes can end.
   */
  maxStalledRuns?: number
  shouldStop?: () => boolean
  onProgress?: (progress: { runs: number; values: number }) => void
}

export interface ShrinkRun {
  /** The values that the run read. */
  records: RandomTapeRecord[]
  /** The run failed in the same way. */
  same: boolean
  /** The run took too long, so it was stopped. */
  slow?: boolean
}

export interface ShrinkResult {
  records: RandomTapeRecord[]
  runs: number
  shrunk: boolean
  /**
   * Shrinking stopped at the deadline, so a smaller input can exist.
   */
  timedOut: boolean
}

const BLOCK_SIZES = [8, 4, 2, 1]
// most of the runs at the end only show that no smaller input fails
const MAX_STALLED_RUNS = 200
const MAX_FAILED_STEPS = 20

// A pass makes one kind of change. Each step changes one place of a fork, and can make many runs.
interface Pass {
  count: (stream: RandomTapeRecord) => number
  step: (stream: RandomTapeRecord, index: number) => Promise<unknown>
}

interface PassState {
  pass: Pass
  input: RandomTapeRecord[] | undefined
  // the steps of each fork in the input
  counts: number[]
  total: number
  done: Set<number>
  // the last step, where the next turn of the pass starts
  position: number
  rank: number
}

/**
 * Changes the values of a failed run and keeps each change that fails in the same way with a
 * smaller input.
 */
export async function shrinkTape(
  initial: RandomTapeRecord[],
  run: (streams: RandomTapeStream[]) => Promise<ShrinkRun>,
  options: ShrinkOptions,
): Promise<ShrinkResult> {
  const maxRuns = options.maxRuns ?? Number.POSITIVE_INFINITY
  let maxStalledRuns = options.maxStalledRuns ?? MAX_STALLED_RUNS
  let best = withZeros(initial)
  let runs = 0
  let runsAtLastShrink = 0
  let shrunk = false
  let stopped = false
  let timedOut = false
  let bestSums = getSums(best)
  const tried = new Set([getKey(best, bestSums, [])])
  const slowRuns: RandomTapeRecord[][] = []
  const random = createRandomSource(getOrderSeed(best))

  const isStopped = () => {
    if (!stopped && options.now() >= options.deadline) {
      timedOut = true
    }
    return (stopped ||=
      timedOut ||
      runs >= maxRuns ||
      runs - runsAtLastShrink >= maxStalledRuns ||
      !!options.shouldStop?.())
  }

  // the last run of `tryChanges` had a step of a draw without a candidate
  let missedSteps = false
  // the last call of `tryChanges` did not run, because a slow run read the same values
  let skippedSlowRun = false

  // A change of the steps of a draw gives a simpler value of the draw, also with the same values.
  const tryChanges = async (changes: Change[], changesSteps = false): Promise<boolean> => {
    missedSteps = false
    skippedSlowRun = false
    if (isStopped()) {
      return false
    }
    // the key comes from the parts of the change, so a candidate that ran before costs no copy
    const key = getKey(best, bestSums, changes)
    if (tried.has(key)) {
      return false
    }
    const indexes = getStreamIndexes(best)
    const changed = new Map<number, Change>()
    for (const change of changes) {
      const index = indexes.get(getPathKey(change.path))
      if (index !== undefined && !changed.has(index)) {
        changed.set(index, change)
      }
    }
    const candidate = best.map((stream, index): RandomTapeStream => {
      const change = changed.get(index)
      const values = change?.segments ? buildValues(change.record, change.segments) : stream.values
      const steps = change?.steps ?? stream.steps
      return steps ? { path: stream.path, values, steps } : { path: stream.path, values }
    })
    shareStreamIndexes(best, candidate)
    // the test does the same with the same values, so it would be slow again
    if (slowRuns.some((records) => readsSameValues(candidate, records))) {
      skippedSlowRun = true
      return false
    }
    tried.add(key)
    runs++
    const result = await run(candidate)
    const records = withZeros(result.records)
    missedSteps = missesSteps(candidate, records)
    // a run that reads more values than the input has, or that misses a step, is not a run of
    // this input
    const same = result.same && !readsPastEnd(candidate, records) && !missedSteps
    const smaller = same && (changesSteps || compareTapes(records, best) < 0)
    if (smaller) {
      // the next smaller input can take as many runs again
      maxStalledRuns = Math.max(maxStalledRuns, (runs - runsAtLastShrink) * 2)
      for (const stream of records) {
        const previous = findStream(best, stream.path)
        if (previous) {
          shareSpanLists(previous, stream)
        }
      }
      best = records
      bestSums = getSums(best)
      shrunk = true
      runsAtLastShrink = runs
      tried.add(getKey(best, bestSums, []))
    } else if (result.slow) {
      slowRuns.push(records)
    }
    options.onProgress?.({ runs, values: countValues(best) })
    return smaller
  }

  const trySegments = (record: RandomTapeRecord, segments: Segment[]): Promise<boolean> =>
    tryChanges([{ path: record.path, record, segments }])

  const getStream = (path: string[]): RandomTapeRecord | undefined => findStream(best, path)

  const getValues = (path: string[]): number[] | undefined => getStream(path)?.values

  // A draw whose adapter has `shrink` gets simpler only through its steps: the passes that change
  // values skip its values, because they can be a seed, and another seed gives another value, not
  // a simpler one.
  const passes: Pass[] = [
    // the whole fork reads zeros
    {
      count: () => 1,
      step: (stream) => trySegments(stream, zerosOutsideFixed(stream, 0, stream.values.length)),
    },
    // remove one part, and then the parts that follow it at the same level, for example the next
    // items of `many`
    {
      count: (stream) => getSpansBySize(stream).length,
      step: async (stream, index) => {
        const input = best
        const part = getSpansBySize(stream)[index]
        const stopIndex = getStopIndex(stream, part)
        const removeParts = (parts: Part[]) =>
          changeParts(
            input,
            stream,
            parts,
            (record, start, end) =>
              stopIndex === undefined || !samePath(record.path, stream.path)
                ? remove(record, start, end)
                : removeAndStop(record, start, end, stopIndex),
            () => undefined,
          )
        if (await tryChanges(removeParts([part]))) {
          const next = getNextParts(stream, part)
          // remove the part and the next `count` parts from the input before the removal
          await findInteger(
            (count) =>
              count <= next.length && tryChanges(removeParts([part, ...next.slice(0, count)])),
          )
        }
      },
    },
    // replace a part with a smaller part of the same kind inside it, for example a subtree
    {
      count: (stream) => getNestedPairs(stream).length,
      step: (stream, index) => {
        const { outer, inner } = getNestedPairs(stream)[index]
        const getInner = (path: readonly string[]) =>
          samePath(stream.path, path)
            ? inner
            : inner.links?.find((link) => samePath(link.path, path))
        return tryChanges(
          changeParts(
            best,
            stream,
            [outer],
            (record, start, end) => {
              const range = getInner(record.path)
              return [
                { start: 0, end: start },
                ...(range ? [{ start: range.start, end: range.end }] : []),
                { start: end, end: record.values.length },
              ]
            },
            getInner,
          ),
        )
      },
    },
    // take the next candidate of the shrinker of a draw, the first one that fails in the same way
    {
      count: (stream) => stream.draws.length,
      step: async ({ path }, index) => {
        let candidate = 0
        while (!isStopped()) {
          const stream = getStream(path)
          const steps = stream?.steps?.[index]
          if (!stream?.steps || !steps) {
            return
          }
          const next = stream.steps.slice()
          next[index] = [...steps, candidate]
          if (await tryChanges([{ path, record: stream, steps: next }], true)) {
            candidate = 0
          } else if (missedSteps || skippedSlowRun) {
            // a slow run that did not read the draw is the same for each candidate
            return
          } else {
            candidate++
          }
        }
      },
    },
    // remove values without a part, starting at the end
    {
      count: (stream) => countBlocks(stream.values.length),
      step: async (stream, index) => {
        const { start, end } = getBlock(stream.values.length, index)
        if (!stream.fixed.some((range) => range.start < end && start < range.end)) {
          await trySegments(stream, remove(stream, start, end))
        }
      },
    },
    // set a part to zeros
    {
      count: (stream) => getSpansBySize(stream).length,
      step: async (stream, index) => {
        await tryChanges(
          changeParts(best, stream, [getSpansBySize(stream)[index]], zerosOutsideFixed, 'keep'),
        )
      },
    },
    // set values to zeros, starting at the end
    {
      count: (stream) => countBlocks(stream.values.length),
      step: async (stream, index) => {
        const { start, end } = getBlock(stream.values.length, index)
        await trySegments(stream, zerosOutsideFixed(stream, start, end))
      },
    },
    // make a value as small as possible
    {
      count: (stream) => stream.values.length,
      step: async ({ path, values, fixed }, index) => {
        if (values[index] && !isFixed(fixed, index)) {
          await simplifyValue(path, index)
          await searchValue(path, index)
        }
      },
    },
  ]

  // Code that reads only some bits or bytes of a value, for example `byte % 36`, can fail for a
  // smaller value that `searchValue` skips. The steps come from the integer shrinker of
  // Hypothesis, plus the byte shifts for `random.bytes()`.
  async function simplifyValue(path: string[], index: number): Promise<void> {
    const getValue = () => getValues(path)?.[index] ?? 0
    // true if the value is this value now
    const tryValue = async (value: number): Promise<boolean> => {
      const stream = getStream(path)
      if (
        !stream ||
        index >= stream.values.length ||
        value > stream.values[index] ||
        isFixed(stream.fixed, index)
      ) {
        return false
      }
      if (value === stream.values[index]) {
        return true
      }
      return trySegments(stream, setValue(stream, index, value))
    }
    if ((await tryValue(0)) || (await tryValue(1))) {
      return
    }
    // clear the high bits
    let base = getValue()
    let bits = 32 - Math.clz32(base)
    await findInteger((count) => count < bits && tryValue(base & (2 ** (bits - count) - 1)))
    // keep 1 or 2 bytes
    for (const shift of [24, 16, 8]) {
      await tryValue(getValue() >>> shift)
    }
    await tryValue(getValue() & 0xff)
    await tryValue(getValue() & 0xffff)
    // shift right
    base = getValue()
    bits = 32 - Math.clz32(base)
    await findInteger((count) => count <= bits && tryValue(base >>> count))
  }

  // the values are monotone: a smaller raw value gives a simpler result
  async function searchValue(path: string[], index: number): Promise<void> {
    let high = getValues(path)?.[index] ?? 0
    let low = -1
    while (low + 1 < high && !isStopped()) {
      const middle = low === -1 ? 0 : low + Math.floor((high - low) / 2)
      const stream = getStream(path)
      if (stream?.values[index] !== high || isFixed(stream.fixed, index)) {
        break
      }
      if (await trySegments(stream, setValue(stream, index, middle))) {
        high = middle
      } else {
        low = middle
      }
    }
  }

  // the next step of the pass that did not run on the current input
  const nextStep = (state: PassState, randomOrder: boolean): number | undefined => {
    if (state.input !== best) {
      state.input = best
      state.counts = best.map((stream) => state.pass.count(stream))
      state.total = state.counts.reduce((sum, count) => sum + count, 0)
      state.done.clear()
    }
    if (state.done.size >= state.total) {
      return undefined
    }
    let index = randomOrder
      ? random.int(0, state.total - 1)
      : Math.min(state.position, state.total - 1)
    while (state.done.has(index)) {
      index = (index + 1) % state.total
    }
    state.position = index
    state.done.add(index)
    return index
  }

  const runStep = async ({ pass, counts }: PassState, index: number): Promise<void> => {
    for (const [i, stream] of best.entries()) {
      if (index < counts[i]) {
        await pass.step(stream, index)
        return
      }
      index -= counts[i]
    }
  }

  // The order of the passes and the limits come from the shrinker of Hypothesis. A pass runs
  // until `MAX_FAILED_STEPS` steps in a row find no smaller input, and then the next pass gets
  // its turn. The search ends when each step of each pass ran on the current input.
  const states: PassState[] = passes.map((pass) => ({
    pass,
    input: undefined,
    counts: [],
    total: 0,
    done: new Set(),
    position: 0,
    rank: 0,
  }))
  let ran = true
  while (ran && !isStopped()) {
    ran = false
    const runsAtLoopStart = runs
    let maxRunsOfFailedStep = 1
    for (const state of states) {
      const start = best
      let failures = 0
      while (failures < MAX_FAILED_STEPS) {
        // the limit leaves room for the rest of the loop, also if only the last pass finds a
        // smaller input
        maxStalledRuns = Math.max(maxStalledRuns, 2 * maxRunsOfFailedStep + runs - runsAtLoopStart)
        if (isStopped()) {
          break
        }
        const index = nextStep(state, failures >= MAX_FAILED_STEPS / 2)
        if (index === undefined) {
          break
        }
        ran = true
        const input = best
        const runsAtStepStart = runs
        await runStep(state, index)
        if (best !== input) {
          failures = 0
        } else if (runs > runsAtStepStart) {
          maxRunsOfFailedStep = Math.max(maxRunsOfFailedStep, runs - runsAtStepStart)
          failures++
        }
      }
      // the next loop starts with the passes that removed values
      state.rank = best === start ? 1 : countValues(best) < countValues(start) ? -1 : 0
    }
    states.sort((a, b) => a.rank - b.rank)
  }
  // a fork that read no values has only the parts that read other forks, or draws that read no values
  return {
    records: withoutZeros(best.filter((record) => record.length || record.draws.length)),
    runs,
    shrunk,
    timedOut,
  }
}

// the blocks of each size in `BLOCK_SIZES`, each size from the end
function countBlocks(length: number): number {
  return BLOCK_SIZES.reduce((sum, size) => sum + Math.max(0, length - size + 1), 0)
}

function getBlock(length: number, index: number): Range {
  for (const size of BLOCK_SIZES) {
    const count = Math.max(0, length - size + 1)
    if (index < count) {
      const start = length - size - index
      return { start, end: start + size }
    }
    index -= count
  }
  return { start: 0, end: 0 }
}

/**
 * Shortlex order: fewer values first, then smaller values.
 */
export function compareTapes(a: RandomTapeStream[], b: RandomTapeStream[]): number {
  const sizeDifference = countValues(a) - countValues(b)
  if (sizeDifference) {
    return sizeDifference
  }
  // the first fork in the order of the paths that is not the same decides
  let firstKey: string | undefined
  let result = 0
  const compare = (key: string, valuesA: number[], valuesB: number[]) => {
    if (firstKey !== undefined && key >= firstKey) {
      return
    }
    let difference = valuesA.length - valuesB.length
    for (let i = 0; !difference && i < valuesA.length; i++) {
      difference = valuesA[i] - valuesB[i]
    }
    if (difference) {
      firstKey = key
      result = difference
    }
  }
  const indexesA = getStreamIndexes(a)
  const indexesB = getStreamIndexes(b)
  for (const [key, index] of indexesA) {
    const other = indexesB.get(key)
    compare(key, a[index].values, other === undefined ? [] : b[other].values)
  }
  for (const [key, index] of indexesB) {
    if (!indexesA.has(key)) {
      compare(key, [], b[index].values)
    }
  }
  return result
}

// The largest `n` for which `test(n)` is true, if `test` is true for each count up to `n`.
// It tries 1 to 4 first, because most results are small. Then it doubles `n` and
// does a binary search. `test(0)` is not called.
async function findInteger(test: (n: number) => Promise<boolean> | boolean): Promise<number> {
  for (let n = 1; n < 5; n++) {
    if (!(await test(n))) {
      return n - 1
    }
  }
  let low = 4
  let high = 5
  while (await test(high)) {
    low = high
    high *= 2
  }
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (await test(middle)) {
      low = middle
    } else {
      high = middle
    }
  }
  return low
}

/**
 * The count of values that the run read, with the zeros.
 */
export function countValues(streams: RandomTapeStream[]): number {
  return streams.reduce((sum, stream) => sum + (stream.length ?? stream.values.length), 0)
}

// A record leaves out the zeros at the end. The search needs them, because the count of reads is
// a part of the size of an input, and a run must not read more values than its input has.
function withZeros(records: RandomTapeRecord[]): RandomTapeRecord[] {
  return records.map((record) =>
    record.values.length < record.length
      ? { ...record, values: [...record.values, ...zeros(record.length - record.values.length)] }
      : record,
  )
}

function withoutZeros(records: RandomTapeRecord[]): RandomTapeRecord[] {
  return records.map((record) => {
    let end = record.values.length
    while (end > 0 && !record.values[end - 1]) {
      end--
    }
    return end < record.values.length ? { ...record, values: record.values.slice(0, end) } : record
  })
}

// a draw applies the steps until a step has no candidate
function missesSteps(candidate: RandomTapeStream[], records: RandomTapeRecord[]): boolean {
  return records.some(({ path, steps = [] }) => {
    const candidateSteps = findStream(candidate, path)?.steps ?? []
    return steps.some((draw, i) => (candidateSteps[i]?.length ?? 0) > draw.length)
  })
}

function readsPastEnd(candidate: RandomTapeStream[], records: RandomTapeRecord[]): boolean {
  return records.some(
    ({ path, length }) => length > (findStream(candidate, path)?.values.length ?? 0),
  )
}

// the seed of the random order of the steps
function getOrderSeed(streams: RandomTapeStream[]): string {
  const parts: string[] = []
  for (const { path, values, steps } of streams) {
    const text = stepsText(steps)
    if (values.length || text) {
      parts.push(JSON.stringify(path), valuesText(values, values.length))
    }
    if (text) {
      parts.push(text)
    }
  }
  return deriveSeed(parts)
}

// the steps without the draws without steps at the end
function stepsText(steps: readonly (readonly number[])[] | undefined): string {
  let end = steps?.length ?? 0
  while (end > 0 && !steps![end - 1].length) {
    end--
  }
  return end ? JSON.stringify(steps!.slice(0, end)) : ''
}

// Each value is 2 UTF-16 code units: `fromCharCode` keeps the lower 16 bits of each argument.
// 4 values in each call are faster than JSON and than one value in each call.
function valuesText(values: number[], length: number): string {
  let text = ''
  let i = 0
  for (; i + 4 <= length; i += 4) {
    const a = values[i]
    const b = values[i + 1]
    const c = values[i + 2]
    const d = values[i + 3]
    text += String.fromCharCode(a, a >>> 16, b, b >>> 16, c, c >>> 16, d, d >>> 16)
  }
  for (; i < length; i++) {
    text += String.fromCharCode(values[i], values[i] >>> 16)
  }
  return text
}

// the candidate has the values that the run read, and zeros after its end are values too
function readsSameValues(candidate: RandomTapeStream[], records: RandomTapeRecord[]): boolean {
  return records.every(({ path, values, length, steps }) => {
    const stream = findStream(candidate, path)
    const candidateValues = stream?.values ?? []
    if (stepsText(stream?.steps) !== stepsText(steps)) {
      return false
    }
    for (let i = 0; i < length; i++) {
      if ((candidateValues[i] ?? 0) !== (values[i] ?? 0)) {
        return false
      }
    }
    return true
  })
}

function isFixed(fixed: RandomDrawRange[], index: number): boolean {
  return fixed.some((range) => range.start <= index && index < range.end)
}

function zeros(length: number): number[] {
  return Array.from({ length }, () => 0)
}
