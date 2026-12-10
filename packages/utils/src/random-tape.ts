import type { RandomAdapter, RandomGenerated, RandomSource } from './random-source'
import { generateRandomValue, getShrinkCandidate, SeededRandom } from './random-source'

/**
 * A part of the input: the values that one method call or one `span` read.
 */
export interface RandomSpan {
  label: string
  start: number
  end: number
  depth: number
  /**
   * The values that a `span` or an item of `many` read from other forks.
   */
  links?: RandomSpanLink[]
}

export interface RandomSpanLink {
  path: readonly string[]
  start: number
  end: number
}

/**
 * The values of one random source. The path has the labels of the forks.
 */
export interface RandomTapeStream {
  path: string[]
  /**
   * The values without the zeros at the end.
   */
  values: number[]
  /**
   * The count of values that the run read, with the zeros at the end.
   */
  length?: number
  /**
   * The steps of the shrinker of each `draw` whose adapter has `shrink`, in the order of these
   * draws: the index of the chosen candidate at each step.
   */
  steps?: (readonly number[])[]
}

export interface RandomTapeRecord extends RandomTapeStream {
  length: number
  spans: RandomSpan[]
  /**
   * The values that each `draw` whose adapter has `shrink` read, in the order of these draws.
   * `steps` has the steps of each of them.
   */
  draws: RandomDrawRange[]
}

export interface RandomDrawRange {
  start: number
  end: number
}

export interface RandomTapeMismatch {
  /** The first forks that read another count of values than the tape has for them. */
  forks: RandomForkMismatch[]
  /** The count of all forks that read another count of values than the tape has for them. */
  count: number
}

export interface RandomForkMismatch {
  /** The labels of the forks. */
  path: string[]
  /** The count of random values that the fork read. */
  read: number
  /** The count of random values that the tape has for the fork. */
  recorded: number
}

/**
 * A method call, or the value of `span`, `many` or `draw`. The calls inside them are not
 * reported, because the value shows their result.
 */
export interface RandomCall {
  path: readonly string[]
  method: string
  args: readonly unknown[]
  result: unknown
  /**
   * The call read only zeros, so its result is the simplest one.
   */
  simplest: boolean
  /**
   * The count of random values that all sources of the tape read until the end of the call.
   */
  reads: number
  /**
   * The effect of the call in words, if the result alone does not show it.
   */
  description?: string
}

export interface RandomTapeOptions {
  /**
   * The values to read. Without them, the tape records the values of the seed.
   */
  streams?: readonly RandomTapeStream[]
  /**
   * What a source reads after the `length` of its stream: zeros, which give the simplest
   * results (to shrink), or the values of its seed (to replay a tape after a change of the code).
   * @default 'zeros'
   */
  afterEnd?: 'zeros' | 'seed'
  /**
   * The count of zeros that a run can read after the end of the tape.
   */
  maxExtraReads?: number
  /**
   * Without it, the tape keeps no values and no spans, and only counts the values and the calls.
   * @default true
   */
  record?: boolean
  onCall?: (call: RandomCall) => void
  /**
   * The count of calls that `onCall` receives. `callCount` counts all calls.
   */
  maxReportedCalls?: number
}

interface OpenSpan {
  readonly state: TapeState
  // the values that the span read from other forks
  links: OpenLink[] | undefined
}

interface OpenLink {
  readonly state: TapeState
  start: number
  end: number
}

interface TapeState {
  readonly path: readonly string[]
  readonly values: number[]
  readonly length: number
  readonly spans: RandomSpan[]
  // the steps of the draws to replay, and the draws of the run with the steps that they applied
  readonly inputSteps: readonly (readonly number[])[]
  readonly draws: RandomDrawRange[]
  readonly steps: number[][]
  drawCount: number
  read: number
  depth: number
}

/**
 * The raw values of a run, for each fork. In replay mode, a source reads the values of the tape,
 * then zeros up to the `length` of its stream, and then zeros or the values of its seed.
 */
export class RandomTape {
  readonly replay: boolean
  readonly afterEnd: 'zeros' | 'seed'
  readonly record: boolean
  readonly onCall: ((call: RandomCall) => void) | undefined
  readonly maxReportedCalls: number
  // the open calls of `span`, `many` and `draw` in all forks
  valueDepth = 0
  // the innermost `span` or item of `many` while the tape records
  openSpan: OpenSpan | undefined
  // the open method calls in all forks; the calls inside a call are not separate parts
  calls = 0
  reads = 0
  // the values other than 0 and the steps of draws: a call that adds none has the simplest result
  changes = 0
  /** The values that the run read outside of an outer `span`, `many` or `draw`. */
  readsOutsideValues = 0
  callCount = 0
  private readonly states = new Map<string, TapeState>()
  private readonly maxExtraReads: number
  private extraReads = 0
  private hasSource = false

  constructor(options: RandomTapeOptions = {}) {
    this.replay = options.streams != null
    this.afterEnd = options.afterEnd ?? 'zeros'
    this.record = options.record ?? true
    this.onCall = options.onCall
    this.maxReportedCalls = options.maxReportedCalls ?? Number.POSITIVE_INFINITY
    this.maxExtraReads = options.maxExtraReads ?? Number.POSITIVE_INFINITY
    for (const { path, values, length = values.length, steps = [] } of options.streams ?? []) {
      this.states.set(JSON.stringify(path), createTapeState(path, values.slice(), length, steps))
    }
  }

  /**
   * Returns a random source that records its values on this tape, or reads them from it.
   */
  createSource(seed: string): RandomSource {
    // each path has one stream, so a second source would write over the values of the first one
    if (this.hasSource) {
      throw new Error('A random tape can have only 1 source.')
    }
    this.hasSource = true
    return new TapeRandom(seed, this, [])
  }

  getState(path: readonly string[]): TapeState {
    const key = JSON.stringify(path)
    let state = this.states.get(key)
    if (!state) {
      state = createTapeState(path, [], 0, [])
      this.states.set(key, state)
    }
    return state
  }

  readPastEnd(): void {
    // code that waits for a value other than 0 would never end
    if (++this.extraReads > this.maxExtraReads) {
      throw new Error(
        `The test read more than ${this.maxExtraReads} random values after the end of the tape.`,
      )
    }
  }

  /**
   * In replay mode, the forks that read another count of values than the tape has: the code
   * changed after the tape was recorded. It keeps at most `maxForks` forks, and counts all.
   */
  getMismatch(maxForks: number): RandomTapeMismatch | undefined {
    if (!this.replay) {
      return undefined
    }
    const forks: RandomForkMismatch[] = []
    let count = 0
    for (const state of this.states.values()) {
      if (state.read === state.length) {
        continue
      }
      if (forks.length < maxForks) {
        forks.push({ path: [...state.path], read: state.read, recorded: state.length })
      }
      count++
    }
    return count ? { forks, count } : undefined
  }

  /** The paths of the forks that read at least one value, also without a record. */
  getReadPaths(): (readonly string[])[] {
    const paths: (readonly string[])[] = []
    for (const state of this.states.values()) {
      if (state.read) {
        paths.push(state.path)
      }
    }
    return paths
  }

  /**
   * The values that each fork read. The zeros at the end are only counted in `length`. A fork
   * that read only zeros has a record too, so that a replay gives it zeros and not the values
   * of its seed.
   */
  getRecords(): RandomTapeRecord[] {
    const records: RandomTapeRecord[] = []
    if (!this.record) {
      return records
    }
    const keys = [...this.states.keys()].sort()
    for (const key of keys) {
      const state = this.states.get(key)!
      // a fork can have only spans that read other forks, or draws that read no values
      if (!state.read && !state.spans.length && !state.draws.length) {
        continue
      }
      const values = state.values.slice(0, state.read)
      let end = values.length
      while (end > 0 && !values[end - 1]) {
        end--
      }
      values.length = end
      const record: RandomTapeRecord = {
        path: [...state.path],
        values,
        length: state.read,
        spans: state.spans.slice(),
        draws: state.draws.slice(),
      }
      if (state.draws.length) {
        record.steps = state.steps.slice()
      }
      records.push(record)
    }
    return records
  }
}

function createTapeState(
  path: readonly string[],
  values: number[],
  length: number,
  inputSteps: readonly (readonly number[])[],
): TapeState {
  return {
    path,
    values,
    length,
    spans: [],
    inputSteps,
    draws: [],
    steps: [],
    drawCount: 0,
    read: 0,
    depth: 0,
  }
}

// The code of a span is synchronous, so its values in one fork are next to each other. A span reads
// few forks, so a search in an array is faster than a map.
function addLink(span: OpenSpan, state: TapeState, start: number, end: number): void {
  const links = (span.links ??= [])
  for (const link of links) {
    if (link.state === state) {
      link.start = Math.min(link.start, start)
      link.end = Math.max(link.end, end)
      return
    }
  }
  links.push({ state, start, end })
}

// the links share the path of the fork, because a span can have many links
function toLinks(links: OpenLink[]): RandomSpanLink[] {
  return links.map(({ state, start, end }) => ({ path: state.path, start, end }))
}

/**
 * Calls `fn`, which reads values from `source`. If the source has a tape, the tape shows
 * one call with this method name, the arguments and the result, and not the calls inside `fn`.
 * `describe` runs only when the tape reports the call.
 */
export function recordRandomCall<T>(
  source: RandomSource,
  method: string,
  args: readonly unknown[],
  fn: () => T,
  describe?: (result: T) => string,
): T {
  return source instanceof TapeRandom ? source.call(method, args, fn, describe) : fn()
}

// the arguments without the `undefined` ones at the end (this is a micro benchmark optimisation)
function getArgs(a: unknown, b: unknown, c: unknown): unknown[] {
  return c !== undefined ? [a, b, c] : b !== undefined ? [a, b] : a !== undefined ? [a] : []
}

// It records the raw values that it reads, or it reads them from the tape. Each method call and
// each span is one part of the input.
class TapeRandom extends SeededRandom {
  // the methods of SeededRandom; they read raw values through the new `uint32`. A new method
  // must be added here, or it shows each raw value as one call.
  private readonly base: Omit<RandomSource, 'seed' | 'fork'>

  private readonly tape: RandomTape
  private readonly path: readonly string[]
  private readonly state: TapeState
  private index = 0

  constructor(seed: string, tape: RandomTape, path: readonly string[]) {
    super(seed)
    this.tape = tape
    this.path = path
    this.state = tape.getState(path)
    const base = {
      uint32: this.uint32,
      int: this.int,
      float: this.float,
      bool: this.bool,
      pick: this.pick,
      weighted: this.weighted,
      shuffle: this.shuffle,
      sample: this.sample,
      subset: this.subset,
      bytes: this.bytes,
      uuid: this.uuid,
      string: this.string,
      span: this.span,
      many: this.many,
      draw: this.draw,
    }
    this.base = base
    // a read inside another method is not a separate part, so it reads directly
    this.uint32 = () => (tape.calls > 0 ? this.read() : this.callMethod('uint32', this.read))
    this.int = (min, max, options) => this.callMethod('int', base.int, min, max, options)
    this.float = (min, max, options) => this.callMethod('float', base.float, min, max, options)
    this.bool = (probability) => this.callMethod('bool', base.bool, probability)
    this.pick = <T>(items: readonly T[]) => this.callMethod('pick', base.pick<T>, items)
    this.weighted = <T>(entries: readonly (readonly [value: T, weight: number])[]) =>
      this.callMethod('weighted', base.weighted<T>, entries)
    this.shuffle = <T>(items: readonly T[]) => this.callMethod('shuffle', base.shuffle<T>, items)
    this.sample = <T>(items: readonly T[], count: number) =>
      this.callMethod('sample', base.sample<T>, items, count)
    this.subset = <T>(items: readonly T[]) => this.callMethod('subset', base.subset<T>, items)
    this.bytes = (length) => this.callMethod('bytes', base.bytes, length)
    this.uuid = () => this.callMethod('uuid', base.uuid)
    this.string = (length, alphabet) => this.callMethod('string', base.string, length, alphabet)
    this.span = (label, fn) => this.callWithValue('span', [label], () => base.span(label, fn))
    this.many = (label, fn, options) =>
      this.callWithValue('many', options === undefined ? [label] : [label, options], () =>
        base.many(label, fn, options),
      )
    this.draw = (label: string, source: unknown): any =>
      this.callWithValue('draw', [label], () => base.draw(label, source))
  }

  private read = (): number => this.readValue(false)

  // the value of a call with a single possible result is 0 on the tape
  protected override skip(): void {
    this.readValue(true)
  }

  private readValue(skipped: boolean): number {
    const state = this.state
    const index = this.index++
    if (index >= state.read) {
      state.read = index + 1
    }
    const tape = this.tape
    let value = 0
    if (!tape.replay) {
      value = this.base.uint32()
    } else {
      // the generator moves on every read, so the values after the tape are the values that
      // the seed has at these places
      const seedValue = tape.afterEnd === 'seed' ? this.base.uint32() : 0
      if (index < state.values.length || index < state.length) {
        value = state.values[index] ?? 0
      } else if (tape.afterEnd === 'seed') {
        value = seedValue
      } else {
        tape.readPastEnd()
      }
    }
    if (skipped) {
      value = 0
    }
    if (tape.record) {
      state.values[index] = value
      const open = tape.openSpan
      if (open && open.state !== state) {
        addLink(open, state, index, index + 1)
      }
    }
    tape.reads++
    if (value) {
      tape.changes++
    }
    if (!tape.valueDepth) {
      tape.readsOutsideValues++
    }
    return value
  }

  call<T>(
    method: string,
    args: readonly unknown[],
    run: () => T,
    describe?: (result: T) => string,
  ): T {
    return this.callMethod(method, run, undefined, undefined, undefined, args, describe)
  }

  // The calls inside a call, for example `int` inside `pick`, are not separate parts. `fn` gets
  // the arguments one by one, so that a call creates no array when nothing reports it.
  private callMethod<T>(
    method: string,
    fn: (a?: any, b?: any, c?: any) => T,
    a?: unknown,
    b?: unknown,
    c?: unknown,
    args?: readonly unknown[],
    describe?: (result: T) => string,
  ): T {
    const tape = this.tape
    if (tape.calls > 0) {
      return fn(a, b, c)
    }
    const state = this.state
    const start = this.index
    const changes = tape.changes
    tape.calls++
    state.depth++
    let result: T
    try {
      result = fn(a, b, c)
    } finally {
      tape.calls--
      state.depth--
    }
    const end = this.index
    if (end > start && tape.record) {
      state.spans.push({ label: `vitest:${method}`, start, end, depth: state.depth })
    }
    if (!tape.valueDepth) {
      if (tape.onCall && tape.callCount < tape.maxReportedCalls) {
        this.report(method, args ?? getArgs(a, b, c), result, changes, describe)
      } else {
        tape.callCount++
      }
    }
    return result
  }

  // the value of the outer `span`, `many` or `draw` is reported instead of the calls inside it
  private callWithValue<T>(method: string, args: readonly unknown[], run: () => T): T {
    const tape = this.tape
    const changes = tape.changes
    tape.valueDepth++
    let result: T
    try {
      result = run()
    } finally {
      tape.valueDepth--
    }
    if (!tape.valueDepth) {
      this.report(method, args, result, changes)
    }
    return result
  }

  private report<T>(
    method: string,
    args: readonly unknown[],
    result: T,
    changes: number,
    describe?: (result: T) => string,
  ) {
    const tape = this.tape
    const index = tape.callCount++
    const onCall = tape.onCall
    if (!onCall || index >= tape.maxReportedCalls) {
      return
    }
    const call: RandomCall = {
      path: this.path,
      method,
      args,
      result,
      simplest: tape.changes === changes,
      reads: tape.reads,
    }
    if (describe) {
      call.description = describe(result)
    }
    onCall(call)
  }

  // The value of a draw is the value of `generate` after the steps of the tape. A step without a
  // candidate ends the steps, so a replay still runs after a change of the code.
  protected override drawValue(
    adapter: RandomAdapter<unknown, unknown>,
    source: unknown,
    label: string,
  ): unknown {
    if (!adapter.shrink) {
      return super.drawValue(adapter, source, label)
    }
    const state = this.state
    const index = state.drawCount++
    const draw: RandomDrawRange = { start: this.index, end: this.index }
    const steps: number[] = []
    // the draws inside `generate` come after this one
    if (this.tape.record) {
      state.draws[index] = draw
      state.steps[index] = steps
    }
    let generated: RandomGenerated<unknown> = generateRandomValue(adapter, source, this, label)
    draw.end = this.index
    for (const step of state.inputSteps[index] ?? []) {
      const candidate = getShrinkCandidate(adapter, source, generated, step, label)
      if (!candidate) {
        break
      }
      generated = candidate
      steps.push(step)
    }
    this.tape.changes += steps.length
    return generated.value
  }

  // the values that decide the length of `many` are not shown as calls
  protected override readMore(probability: number): boolean {
    this.tape.calls++
    try {
      return this.base.bool(probability)
    } finally {
      this.tape.calls--
    }
  }

  protected override withSpan<T>(label: string, fn: () => T): T {
    const state = this.state
    const tape = this.tape
    const start = this.index
    const depth = state.depth++
    const outer = tape.openSpan
    const open: OpenSpan | undefined = tape.record ? { state, links: undefined } : undefined
    tape.openSpan = open ?? outer
    try {
      return fn()
    } finally {
      state.depth--
      if (open) {
        tape.openSpan = outer
        const end = this.index
        if (end > start || open.links) {
          const span: RandomSpan = { label, start, end, depth }
          if (open.links) {
            span.links = toLinks(open.links)
          }
          state.spans.push(span)
        }
        // the outer span also read the values of this span
        if (outer) {
          if (outer.state !== state && end > start) {
            addLink(outer, state, start, end)
          }
          for (const link of open.links ?? []) {
            if (link.state !== outer.state) {
              addLink(outer, link.state, link.start, link.end)
            }
          }
        }
      }
    }
  }

  protected override createFork(seed: string, label: string): SeededRandom {
    return new TapeRandom(seed, this.tape, [...this.path, label])
  }
}

const TAPE_VERSION = 1

let encoder: TextEncoder | undefined

export function encodeRandomTape(streams: readonly RandomTapeStream[]): string {
  const bytes: number[] = [TAPE_VERSION]
  writeVarint(bytes, streams.length)
  for (const { path, values, length = values.length } of streams) {
    writeVarint(bytes, path.length)
    for (const label of path) {
      const encoded = (encoder ??= new TextEncoder()).encode(label)
      writeVarint(bytes, encoded.length)
      bytes.push(...encoded)
    }
    writeVarint(bytes, length)
    writeVarint(bytes, values.length)
    for (const value of values) {
      writeVarint(bytes, value)
    }
  }
  // the steps of the draws follow the streams, so a tape without steps ends after the streams
  const steps = streams.flatMap((stream, index) => {
    const draws = stream.steps ?? []
    let end = draws.length
    while (end > 0 && !draws[end - 1].length) {
      end--
    }
    return end ? [{ index, draws: draws.slice(0, end) }] : []
  })
  if (steps.length) {
    writeVarint(bytes, steps.length)
    for (const { index, draws } of steps) {
      writeVarint(bytes, index)
      writeVarint(bytes, draws.length)
      for (const draw of draws) {
        writeVarint(bytes, draw.length)
        for (const step of draw) {
          writeVarint(bytes, step)
        }
      }
    }
  }
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// `null` if the text is not a valid tape
export function decodeRandomTape(text: string): RandomTapeStream[] | null {
  if (!/^[\w-]+$/.test(text)) {
    return null
  }
  let binary: string
  try {
    binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  } catch {
    return null
  }
  let offset = 0
  // -1 if the text ends in the middle of the value, or the value has more than 32 bits
  const readVarint = (): number => {
    let value = 0
    let factor = 1
    for (let i = 0; i < 5 && offset < binary.length; i++) {
      const byte = binary.charCodeAt(offset++)
      value += (byte & 0x7f) * factor
      if (byte < 0x80) {
        return value > 0xffff_ffff ? -1 : value
      }
      factor *= 128
    }
    return -1
  }
  if (readVarint() !== TAPE_VERSION) {
    return null
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const streams: RandomTapeStream[] = []
  const streamCount = readVarint()
  if (streamCount < 0) {
    return null
  }
  for (let i = 0; i < streamCount; i++) {
    const path: string[] = []
    const labelCount = readVarint()
    if (labelCount < 0) {
      return null
    }
    for (let j = 0; j < labelCount; j++) {
      const length = readVarint()
      if (length < 0 || offset + length > binary.length) {
        return null
      }
      const bytes = Uint8Array.from(binary.slice(offset, offset + length), (char) =>
        char.charCodeAt(0),
      )
      offset += length
      try {
        path.push(decoder.decode(bytes))
      } catch {
        return null
      }
    }
    const length = readVarint()
    const valueCount = readVarint()
    if (length < 0 || valueCount < 0 || valueCount > length) {
      return null
    }
    const values: number[] = []
    for (let j = 0; j < valueCount; j++) {
      const value = readVarint()
      if (value < 0) {
        return null
      }
      values.push(value)
    }
    streams.push({ path, values, length })
  }
  if (offset < binary.length) {
    const count = readVarint()
    if (count < 1 || count > streams.length) {
      return null
    }
    let lastIndex = -1
    for (let i = 0; i < count; i++) {
      const index = readVarint()
      const drawCount = readVarint()
      if (index <= lastIndex || index >= streams.length || drawCount < 1) {
        return null
      }
      lastIndex = index
      const draws: number[][] = []
      for (let j = 0; j < drawCount; j++) {
        const stepCount = readVarint()
        if (stepCount < 0) {
          return null
        }
        const steps: number[] = []
        for (let k = 0; k < stepCount; k++) {
          const step = readVarint()
          if (step < 0) {
            return null
          }
          steps.push(step)
        }
        draws.push(steps)
      }
      streams[index].steps = draws
    }
  }
  return offset === binary.length ? streams : null
}

// 7 bits in each byte; the high bit marks that more bytes follow
function writeVarint(bytes: number[], value: number): void {
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80)
    value = Math.floor(value / 128)
  }
  bytes.push(value)
}
