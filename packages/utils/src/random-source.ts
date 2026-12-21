export interface RandomSource {
  /**
   * The seed of this random source as 16 hexadecimal digits.
   * @see {@link https://vitest.dev/api/random#seed}
   */
  readonly seed: string
  /**
   * Returns an integer in `[0, 2^32)`.
   * @see {@link https://vitest.dev/api/random#uint32}
   */
  uint32: () => number
  /**
   * Returns an integer in `[min, max]`. Each integer has the same chance. With `edgeCases`,
   * 1 of 16 calls returns an edge case: `min`, `max`, 0, 1 or -1.
   * @see {@link https://vitest.dev/api/random#int}
   */
  int: (min: number, max: number, options?: RandomNumberOptions) => number
  /**
   * Returns a BigInt in `[min, max]`, for a range of any size. Each integer has the same chance.
   * With `edgeCases`, 1 of 16 calls returns an edge case: `min`, `max`, 0, 1 or -1.
   * @see {@link https://vitest.dev/api/random#bigint}
   */
  bigint: (min: bigint, max: bigint, options?: RandomNumberOptions) => bigint
  /**
   * Returns a float in `[min, max)`, never `NaN`, `Infinity` or `-Infinity`. If `min` equals
   * `max`, returns `min`. Without arguments, it returns a float in `[0, 1)`, like `Math.random()`.
   * Without `edgeCases`, `max - min` must be at most `Number.MAX_VALUE`.
   *
   * With `edgeCases`, `float` spreads its values by their size, so very large, very small and
   * subnormal floats are common. Like `int`, it also returns one of these exact edge case values in
   * 1 of 16 calls, if the range contains it: `min`, the largest float below `max`, 0, -0,
   * `Number.MIN_VALUE`, `Number.EPSILON`, `Number.MAX_SAFE_INTEGER` and their negatives. With
   * `edgeCases`, `max - min` can be larger than `Number.MAX_VALUE`. `float` never returns
   * `Number.MAX_VALUE`.
   * @see {@link https://vitest.dev/api/random#float}
   */
  float: (min?: number, max?: number, options?: RandomNumberOptions) => number
  /**
   * Returns `true` with the given probability.
   * @see {@link https://vitest.dev/api/random#bool}
   */
  bool: (probability?: number) => boolean
  /**
   * Returns one item of the array. Each item has the same chance.
   * @see {@link https://vitest.dev/api/random#pick}
   */
  pick: <T>(items: readonly T[]) => T
  /**
   * Returns one value. The chance of each value is its weight divided by the sum of all weights.
   * @see {@link https://vitest.dev/api/random#weighted}
   */
  weighted: <T>(entries: readonly (readonly [value: T, weight: number])[]) => T
  /**
   * Returns a shuffled copy of the array.
   * @see {@link https://vitest.dev/api/random#shuffle}
   */
  shuffle: <T>(items: readonly T[]) => T[]
  /**
   * Returns `count` different items of the array in a random order.
   * @see {@link https://vitest.dev/api/random#sample}
   */
  sample: <T>(items: readonly T[], count: number) => T[]
  /**
   * Returns a random subset of the array, preserving the original item order.
   * All subset sizes, from zero to the full array length, are equally likely.
   * @see {@link https://vitest.dev/api/random#subset}
   */
  subset: <T>(items: readonly T[]) => T[]
  /**
   * Returns `length` random bytes.
   * @see {@link https://vitest.dev/api/random#bytes}
   */
  bytes: (length: number) => Uint8Array
  /**
   * Returns a version 4 UUID.
   * @see {@link https://vitest.dev/api/random#uuid}
   */
  uuid: () => string
  /**
   * Returns a string of characters of the alphabet, which is printable ASCII by default.
   *
   * A string alphabet is split into code points. In an array, each item is one character. A number
   * is the count of characters. With `min` or `max`, the count is random, and shrinking can remove
   * any character.
   * @see {@link https://vitest.dev/api/random#string}
   */
  string: (length: number | RandomLengthOptions, alphabet?: string | readonly string[]) => string
  /**
   * Returns an independent random source. Its values depend only on this seed and the label,
   * not on the values that this random source returned before. Each label can be used one time:
   * a second fork with the same label would return the same values, so it throws an error.
   * @see {@link https://vitest.dev/api/random#fork}
   */
  fork: (label: string) => RandomSource
  /**
   * Calls `fn` and returns its result. The values that `fn` reads are one part of the input:
   * shrinking removes or simplifies the part as a whole. `fn` must not be async.
   * @see {@link https://vitest.dev/api/random#span}
   */
  span: <T>(label: string, fn: () => T) => T
  /**
   * Returns an array of the results of `fn`. Before each item, it reads one value that decides if
   * the array gets one more item, so that shrinking can remove any item.
   * The label names the array in the output of shrinking. `fn` must not be async.
   * @see {@link https://vitest.dev/api/random#many}
   */
  many: <T>(label: string, fn: (index: number) => T, options?: RandomManyOptions<T>) => T[]
  /**
   * Returns a value from a generator of another library, for example an arbitrary of fast-check.
   * The last adapter of `vi.addRandomAdapter()` that accepts `source` makes the value. If no
   * adapter accepts it, `draw` returns `source`.
   * Copy the generated value before changing it, because shrinking can reuse it.
   * @see {@link https://vitest.dev/api/random#draw}
   */
  draw: RandomDraw
}

export interface RandomDraw {
  <T>(label: string, source: RandomDrawable<T>[keyof RandomDrawable<T>]): T
  <T>(label: string, source: T): T
}

/**
 * The generators that `random.draw()` accepts. A library adds the type of its generators, for
 * example `fastCheck: fc.Arbitrary<T>`, so that `draw` returns `T`.
 */
// oxlint-disable-next-line no-unused-vars -- a library uses `T` in its type
export interface RandomDrawable<T> {}

/**
 * Makes values for `random.draw()` from the generators of a library.
 */
export interface RandomAdapter<S, C = undefined> {
  /**
   * The name of the adapter in error messages. An adapter replaces an earlier adapter with the
   * same label.
   */
  label: string
  /**
   * Returns `true` for the generators of the library.
   */
  test: (value: unknown) => value is S
  /**
   * Makes a value. It gets its random values only from the methods of `random`, and it cannot be
   * async. Shrinking can reuse an earlier result without calling `generate` again.
   */
  generate: (source: S, random: RandomSource) => RandomGenerated<C>
  /**
   * Returns simpler candidates of a value, the best first. It calls no methods of `random`, and it
   * cannot be async. With it, shrinking keeps the results of the `random` methods that `generate`
   * calls, so `generate` can use a result as a seed. Without it, shrinking changes these results.
   * Do not change `value` or `context`: another candidate can use them again.
   */
  shrink?: (source: S, value: unknown, context: C) => Iterable<RandomGenerated<C>>
}

/**
 * A value of an adapter, and the data that `shrink` needs for it.
 */
export type RandomGenerated<C> = undefined extends C
  ? { value: unknown; context?: C }
  : { value: unknown; context: C }

export interface RandomNumberOptions {
  /**
   * Picks values that are more likely to find bugs. In 1 of 16 calls, the result is an exact
   * edge case value where bugs often occur, such as `min`, 0 or the largest value in the range.
   * `float` also spreads its other values by their size, so very small and very large floats
   * appear. Use it for test inputs and not for probabilities, because the values no longer have
   * the same chance.
   * @default false
   */
  edgeCases?: boolean
}

export interface RandomLengthOptions {
  /**
   * The minimum length.
   * @default 0
   */
  min?: number
  /**
   * The maximum length.
   * @default Infinity
   */
  max?: number
}

export interface RandomManyOptions<T = unknown> extends RandomLengthOptions {
  /**
   * Returns only items that are different from each other. A function returns the value that
   * must be different, for example the id of an item.
   * @default false
   */
  unique?: boolean | ((item: T) => unknown)
}

const UINT32_RANGE = 2 ** 32
const UINT32_RANGE_BIGINT = 2n ** 32n
const UINT25_RANGE = 2 ** 25
const UINT26_RANGE = 2 ** 26
const UINT52_RANGE = 2 ** 52
const UINT53_RANGE = 2 ** 53
// with `edgeCases`, `int`, `bigint` and `float` return an edge case for the top 1/16 of the raw values
const EDGE_RANGE = 2 ** 28
const EDGE_START = UINT32_RANGE - EDGE_RANGE
// the exponent of Number.MIN_VALUE
const MIN_EXPONENT = -1074
// with `edgeCases`, the edge cases of `float` besides `min` and the largest float below `max`
const FLOAT_EDGES = [
  0,
  -0,
  Number.MIN_VALUE,
  -Number.MIN_VALUE,
  Number.EPSILON,
  -Number.EPSILON,
  Number.MAX_SAFE_INTEGER,
  -Number.MAX_SAFE_INTEGER,
]

let hexBytes: string[] | undefined
let asciiUnits: string[] | undefined
let floatView: DataView | undefined
// the last result of `floatStep`
let lastStepRange = 0
let lastStepBits = 0
let lastStep = 0
// the edge cases of a single call of `int`, reused so that a call creates no array
const edges = [0, 0, 0, 0, 0]
// Numbers are exact only up to 2^53 and BigInt is slow, so 64-bit values are two 32-bit
// halves: `high` and `low`. `mix64` and `multiply64` return their result in these variables,
// so that a call does not create an array.
let mixHigh = 0
let mixLow = 0

export function deriveSeed(parts: readonly string[]): string {
  // FNV-1a 64 with UTF-16 code units in place of bytes: `hash = (hash ^ unit) * (2^40 + 0x1b3)`
  // modulo 2^64. The hash is 4 limbs of 16 bits (`v3` is the top), so that every value stays a
  // small integer. The length of each part (2 units) comes first, so ['ab', 'c'] and
  // ['a', 'bc'] differ.
  let v0 = 0x2325
  let v1 = 0x8422
  let v2 = 0x9ce4
  let v3 = 0xcbf2
  for (const part of parts) {
    for (let i = -2; i < part.length; i++) {
      v0 ^= i >= 0 ? part.charCodeAt(i) : i === -2 ? part.length >>> 16 : part.length & 0xffff
      const t0 = v0 * 0x1b3
      let t1 = v1 * 0x1b3
      // 2^40 adds each limb, 8 bits higher, to the limb 2 places up
      let t2 = v2 * 0x1b3 + (v0 << 8)
      const t3 = v3 * 0x1b3 + (v1 << 8)
      t1 += t0 >>> 16
      t2 += t1 >>> 16
      v0 = t0 & 0xffff
      v1 = t1 & 0xffff
      v2 = t2 & 0xffff
      v3 = (t3 + (t2 >>> 16)) & 0xffff
    }
  }
  mix64(((v3 << 16) | v2) >>> 0, ((v1 << 16) | v0) >>> 0)
  return toHex(mixHigh) + toHex(mixLow)
}

export function isSeed(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 16 &&
    parseHex(value, 0) !== -1 &&
    parseHex(value, 8) !== -1
  )
}

// the value of the 8 hexadecimal digits from `start`, or -1 if a character is not a digit
function parseHex(text: string, start: number): number {
  let value = 0
  for (let i = start; i < start + 8; i++) {
    const code = text.charCodeAt(i)
    // `| 32` maps A-F to a-f, and no other character to a-f
    const lower = code | 32
    if (code >= 48 && code <= 57) {
      value = value * 16 + code - 48
    } else if (lower >= 97 && lower <= 102) {
      value = value * 16 + lower - 87
    } else {
      return -1
    }
  }
  return value
}

export function createRandomSource(seed: string): RandomSource {
  return new SeededRandom(seed)
}

export const ITEM_LABEL = 'vitest:item'

/**
 * A fork for Vitest itself. `random.fork()` does not accept a label that starts with `vitest:`.
 */
export function forkVitestRandom(source: RandomSource, label: `vitest:${string}`): RandomSource {
  return source instanceof SeededRandom ? SeededRandom.addFork(source, label) : source.fork(label)
}

/**
 * Gives values to the outer `span`, `many` and `draw` calls of a random source and its forks.
 * `path` has the labels of the forks. A call without a value calls `run`.
 * @internal
 */
export interface RandomExampleLookup {
  call: <T>(
    path: readonly string[],
    method: 'span' | 'many' | 'draw',
    label: string,
    run: () => T,
  ) => T
}

const adapters: RandomAdapter<any, any>[] = []

export function addRandomAdapter<S, C = undefined>(adapter: RandomAdapter<S, C>): void {
  if (
    typeof adapter !== 'object' ||
    adapter === null ||
    typeof adapter.label !== 'string' ||
    typeof adapter.test !== 'function' ||
    typeof adapter.generate !== 'function' ||
    (adapter.shrink !== undefined && typeof adapter.shrink !== 'function')
  ) {
    throw new TypeError(
      'vi.addRandomAdapter() expects an object with a string "label" and the functions "test", "generate" and optionally "shrink".',
    )
  }
  // a setup file registers its adapter again for each test file if the files share a worker
  const index = adapters.findIndex((other) => other.label === adapter.label)
  if (index !== -1) {
    adapters.splice(index, 1)
  }
  adapters.push(adapter)
}

// the last registered adapter wins, as with snapshot serializers
function findRandomAdapter(source: unknown): RandomAdapter<unknown, unknown> | undefined {
  for (let i = adapters.length - 1; i >= 0; i--) {
    if (adapters[i].test(source)) {
      return adapters[i]
    }
  }
  return undefined
}

export function generateRandomValue(
  adapter: RandomAdapter<unknown, unknown>,
  source: unknown,
  random: RandomSource,
  label: string,
): RandomGenerated<unknown> {
  return checkGenerated(adapter.generate(source, random), adapter, 'generate', label)
}

/**
 * The candidate of `shrink` with this index, or `undefined` if `shrink` has fewer candidates.
 */
export function getShrinkCandidate(
  adapter: RandomAdapter<unknown, unknown>,
  source: unknown,
  current: RandomGenerated<unknown>,
  index: number,
  label: string,
): RandomGenerated<unknown> | undefined {
  const candidates = checkNotAsync(
    adapter.shrink?.(source, current.value, current.context) ?? [],
    adapter,
    'shrink',
    label,
  )
  if (typeof candidates[Symbol.iterator] !== 'function') {
    if (typeof candidates === 'object' && Symbol.asyncIterator in candidates) {
      throw new TypeError(
        `The random adapter "${adapter.label}" returned an async iterable from shrink() in random.draw("${label}"). shrink() cannot be async.`,
      )
    }
    throw new TypeError(
      `The random adapter "${adapter.label}" returned ${typeof candidates} from shrink() in random.draw("${label}"). Return an iterable of objects with a "value" property.`,
    )
  }
  let i = 0
  for (const candidate of candidates) {
    if (i++ === index) {
      return checkGenerated(candidate, adapter, 'shrink', label)
    }
  }
  return undefined
}

function checkGenerated(
  generated: unknown,
  adapter: RandomAdapter<unknown, unknown>,
  method: string,
  label: string,
): RandomGenerated<unknown> {
  checkNotAsync(generated, adapter, method, label)
  if (typeof generated !== 'object' || generated === null || !('value' in generated)) {
    throw new TypeError(
      `The random adapter "${adapter.label}" returned ${generated === null ? 'null' : typeof generated} from ${method}() in random.draw("${label}"). Return an object with a "value" property.`,
    )
  }
  return generated
}

function checkNotAsync<T>(
  result: T,
  adapter: RandomAdapter<unknown, unknown>,
  method: string,
  label: string,
): T {
  if (isPromiseLike(result)) {
    Promise.resolve(result).catch(() => {})
    throw new TypeError(
      `The random adapter "${adapter.label}" returned a promise from ${method}() in random.draw("${label}"). ${method}() cannot be async.`,
    )
  }
  return result
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  )
}

/**
 * The outer `span`, `many` and `draw` calls of `source` and of the forks that it creates from now
 * on take their values from the example.
 */
export function setRandomExample(source: RandomSource, example: RandomExampleLookup): void {
  if (source instanceof SeededRandom) {
    source._example = example
  }
}

/**
 * Keeps the forks that `source` and its forks create from now on, so that `getRandomStates`
 * can read their states. `false` releases the forks.
 */
export function trackRandomStates(source: RandomSource, track = true): void {
  if (source instanceof SeededRandom) {
    SeededRandom.trackForks(source, track)
  }
}

/**
 * The state of the generator of `source` and of each tracked fork that returned values, by the
 * labels of the fork as JSON. With the same seed, the same state means the same count of values.
 */
export function getRandomStates(source: RandomSource): Map<string, string> {
  return source instanceof SeededRandom ? SeededRandom.getStates(source) : new Map()
}

function hasEdgeCases(options: RandomNumberOptions | undefined, method: string): boolean {
  const edgeCases = options?.edgeCases ?? false
  if (typeof edgeCases !== 'boolean') {
    throw new TypeError(
      `random.${method}() expects a boolean "edgeCases" option, received ${JSON.stringify(edgeCases)}.`,
    )
  }
  return edgeCases
}

function assertLabel(label: unknown, method: string): void {
  if (typeof label !== 'string') {
    throw new TypeError(
      `random.${method}() expects a string label, received ${label === null ? 'null' : typeof label}.`,
    )
  }
  // `$label` is the key of the values of a label that runs more than once in an example
  if (label.startsWith('$')) {
    throw new TypeError(
      `random.${method}() expects a label that does not start with "$", received "${label}".`,
    )
  }
  // Vitest uses these labels for its own forks and parts
  if (label.startsWith('vitest:')) {
    throw new TypeError(
      `random.${method}() expects a label that does not start with "vitest:", received "${label}".`,
    )
  }
}

// the values that other code reads during an `await` would join the part
function assertNotAsync<T>(result: T, method: string): T {
  if (isPromiseLike(result)) {
    Promise.resolve(result).catch(() => {})
    throw new TypeError(`${method} expects a function that is not async.`)
  }
  return result
}

// Each method maps raw values of 0 to its simplest result (the number nearest to 0, `false`,
// the first item, the same order), and smaller raw values to simpler results. Shrinking
// depends on it.
export class SeededRandom implements RandomSource {
  readonly seed: string
  private readonly generator: GeneratorState
  private forks: Set<string> | undefined
  private tracksForks = false
  /** @internal */
  _example: RandomExampleLookup | undefined
  // the labels of the forks, as the keys of an example have them
  private examplePath: readonly string[] = []

  constructor(seed: string) {
    this.generator = createGeneratorState(seed)
    this.seed = seed.toLowerCase()
  }

  // one step of xoshiro128** (https://prng.di.unimi.it/xoshiro128starstar.c)
  uint32 = (): number => {
    const state = this.generator
    const s0 = state.s0
    const s1 = state.s1
    const result = Math.imul(rotateLeft(Math.imul(s1, 5), 7), 9) >>> 0
    const t = s1 << 9
    const s2 = state.s2 ^ s0
    const s3 = state.s3 ^ s1
    state.s1 = s1 ^ s2
    state.s0 = s0 ^ s3
    state.s2 = s2 ^ t
    state.s3 = rotateLeft(s3, 11)
    return result
  }

  int = (min: number, max: number, options?: RandomNumberOptions): number => {
    const edgeCases = hasEdgeCases(options, 'int')
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) {
      throw new RangeError(
        `random.int() expects safe integers with min <= max, received ${min} and ${max}.`,
      )
    }
    const range = max - min + 1
    // The edge cases have their own raw value, so that their share is the same for each range.
    // The integer is always read, so that a call reads the same count of raw values.
    const edge = edgeCases ? this.readRaw(range > 1) : 0
    const value =
      range > UINT32_RANGE ? this.largeInt(min, max) : integerAt(min, max, this.itemIndex(range))
    return edge >= EDGE_START ? integerEdge(min, max, edge - EDGE_START) : value
  }

  bigint = (min: bigint, max: bigint, options?: RandomNumberOptions): bigint => {
    const edgeCases = hasEdgeCases(options, 'bigint')
    if (typeof min !== 'bigint' || typeof max !== 'bigint' || min > max) {
      throw new RangeError(
        `random.bigint() expects BigInts with min <= max, received ${formatBigIntArgument(min)} and ${formatBigIntArgument(max)}.`,
      )
    }
    const range = max - min + 1n
    const edge = edgeCases ? this.readRaw(range > 1n) : 0
    const value = bigIntegerAt(min, max, this.bigIndex(range))
    return edge >= EDGE_START ? bigIntegerEdge(min, max, edge - EDGE_START) : value
  }

  float = (min = 0, max = 1, options?: RandomNumberOptions): number => {
    const edgeCases = hasEdgeCases(options, 'float')
    if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
      throw new RangeError(
        `random.float() expects finite numbers with min <= max, received ${min} and ${max}.`,
      )
    }
    if (edgeCases) {
      if (min === max) {
        return min
      }
      const first = this.uint32()
      if (first >= EDGE_START) {
        // the 2 raw values of the float that an edge case replaces
        this.skip()
        this.skip()
        return floatEdge(min, max, first - EDGE_START)
      }
      return this.magnitudeFloat(min, max, first)
    }
    const range = max - min
    if (!Number.isFinite(range)) {
      throw new RangeError(
        `random.float() supports a range of at most Number.MAX_VALUE, received ${min} and ${max}. Use { edgeCases: true } for a larger range.`,
      )
    }
    if (range === 0) {
      return min
    }
    let value = this.floatIn(min, max, range)
    // `max - min` can round up, which can give a float outside the range
    while (value < min || value >= max) {
      value = this.floatIn(min, max, range)
    }
    return value
  }

  bool = (probability = 0.5): boolean => {
    if (!(probability >= 0 && probability <= 1)) {
      throw new RangeError(
        `random.bool() expects a probability between 0 and 1, received ${probability}.`,
      )
    }
    if (probability === 0 || probability === 1) {
      this.skip()
      return probability === 1
    }
    // The inverted bits of the raw values are a number in [0, 1), and the result is `true` if it is
    // below the probability, so that a raw 0 gives `false`. The next raw value is read only while
    // all bits are equal, so each probability is exact.
    let rest = probability
    while (rest > 0) {
      rest *= UINT32_RANGE
      const bits = Math.floor(rest)
      rest -= bits
      const inverted = UINT32_RANGE - 1 - this.uint32()
      if (inverted !== bits) {
        return inverted < bits
      }
    }
    return false
  }

  pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new RangeError('random.pick() cannot pick from an empty array.')
    }
    return items[this.itemIndex(items.length)]
  }

  weighted = <T>(entries: readonly (readonly [value: T, weight: number])[]): T => {
    let total = 0
    let positive = 0
    for (const [, weight] of entries) {
      if (!Number.isFinite(weight) || weight < 0) {
        throw new RangeError(
          `random.weighted() expects finite weights that are 0 or more, received ${weight}.`,
        )
      }
      total += weight
      if (weight > 0) {
        positive++
      }
    }
    if (!Number.isFinite(total)) {
      throw new RangeError(
        'random.weighted() supports a sum of weights of at most Number.MAX_VALUE.',
      )
    }
    if (total === 0) {
      throw new RangeError('random.weighted() needs at least one weight above 0.')
    }
    if (positive === 1) {
      // the 2 raw values of the float below
      this.skip()
      this.skip()
      return entries.find(([, weight]) => weight > 0)![0]
    }
    // 27 bits of the first raw value and 26 bits of the second one make a float in [0, 1) with
    // 53 bits, as many as a float can hold
    const high = this.uint32() >>> 5
    const low = this.uint32() >>> 6
    let target = ((high * UINT26_RANGE + low) / UINT53_RANGE) * total
    let lastIndex = 0
    for (let i = 0; i < entries.length; i++) {
      const [value, weight] = entries[i]
      if (weight === 0) {
        continue
      }
      if (target < weight) {
        return value
      }
      target -= weight
      lastIndex = i
    }
    // rounding errors can leave a small rest after the last weight
    return entries[lastIndex][0]
  }

  shuffle = <T>(items: readonly T[]): T[] => {
    const result = [...items]
    for (let i = result.length - 1; i > 0; i--) {
      // a raw 0 gives `j = i`, so the item stays in place
      const j = i - this.itemIndex(i + 1)
      const item = result[i]
      result[i] = result[j]
      result[j] = item
    }
    return result
  }

  sample = <T>(items: readonly T[], count: number): T[] => {
    if (!Number.isSafeInteger(count) || count < 0 || count > items.length) {
      throw new RangeError(
        `random.sample() expects a count between 0 and ${items.length}, received ${count}.`,
      )
    }
    const result = [...items]
    for (let i = 0; i < count; i++) {
      const j = i + this.itemIndex(result.length - i)
      const item = result[i]
      result[i] = result[j]
      result[j] = item
    }
    result.length = count
    return result
  }

  subset = <T>(items: readonly T[]): T[] => {
    // With one rate for all items, each count of items has the same chance. With a fair decision
    // for each item, almost all results have about half of the items.
    const rate = this.float()
    const result: T[] = []
    for (let i = 0; i < items.length; i++) {
      if (this.bool(rate)) {
        result.push(items[i])
      }
    }
    return result
  }

  bytes = (length: number): Uint8Array => {
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new RangeError(`random.bytes() expects a length of 0 or more, received ${length}.`)
    }
    const bytes = new Uint8Array(length)
    for (let i = 0; i < length; i += 4) {
      const value = this.uint32()
      for (let byte = 0; byte < 4 && i + byte < length; byte++) {
        bytes[i + byte] = value >>> (byte * 8)
      }
    }
    return bytes
  }

  uuid = (): string => {
    const bytes = this.bytes(16)
    // the version (4) and the variant (binary 10) of RFC 9562
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = getHexBytes()
    let uuid = ''
    for (let i = 0; i < 16; i++) {
      uuid += hex[bytes[i]]
      // groups of 8-4-4-4-12 hexadecimal digits
      if (i === 3 || i === 5 || i === 7 || i === 9) {
        uuid += '-'
      }
    }
    return uuid
  }

  string = (
    length: number | RandomLengthOptions,
    alphabet?: string | readonly string[],
  ): string => {
    const units = getUnits(alphabet)
    if (typeof length === 'number') {
      if (!Number.isSafeInteger(length) || length < 0) {
        throw new RangeError(`random.string() expects a length of 0 or more, received ${length}.`)
      }
      let text = ''
      for (let i = 0; i < length; i++) {
        text += units[this.itemIndex(units.length)]
      }
      return text
    }
    if (typeof length !== 'object' || length === null) {
      throw new TypeError(
        `random.string() expects a length or an object with "min" or "max", received ${length === null ? 'null' : typeof length}.`,
      )
    }
    const range = getLengthRange('random.string()', length)
    const pickUnit = () => units[this.itemIndex(units.length)]
    return this.readItems('random.string()', range, pickUnit, false).join('')
  }

  fork = (label: string): RandomSource => {
    assertLabel(label, 'fork')
    return SeededRandom.addFork(this, label)
  }

  span = <T>(label: string, fn: () => T): T => {
    assertLabel(label, 'span')
    const run = () => this.withSpan(label, () => assertNotAsync(fn(), `random.span("${label}")`))
    return this._example ? this._example.call(this.examplePath, 'span', label, run) : run()
  }

  many = <T>(label: string, fn: (index: number) => T, options: RandomManyOptions<T> = {}): T[] => {
    assertLabel(label, 'many')
    const name = `random.many("${label}")`
    if (typeof fn !== 'function') {
      throw new TypeError(
        `${name} expects a function as the second argument, received ${fn === null ? 'null' : typeof fn}.`,
      )
    }
    if (typeof options !== 'object' || options === null) {
      throw new TypeError(
        `${name} expects an object with the options, received ${options === null ? 'null' : typeof options}.`,
      )
    }
    const range = getLengthRange(name, options)
    const unique = options.unique ?? false
    if (typeof unique !== 'boolean' && typeof unique !== 'function') {
      throw new TypeError(
        `${name} expects a boolean or a function as the "unique" option, received ${unique === null ? 'null' : typeof unique}.`,
      )
    }
    const run = () => this.withSpan(label, () => this.readItems(name, range, fn, unique))
    return this._example ? this._example.call(this.examplePath, 'many', label, run) : run()
  }

  draw: RandomDraw = (label: string, source: unknown): any => {
    assertLabel(label, 'draw')
    const run = () => {
      const adapter = findRandomAdapter(source)
      return adapter ? this.withSpan(label, () => this.drawValue(adapter, source, label)) : source
    }
    return this._example ? this._example.call(this.examplePath, 'draw', label, run) : run()
  }

  protected drawValue(
    adapter: RandomAdapter<unknown, unknown>,
    source: unknown,
    label: string,
  ): unknown {
    return generateRandomValue(adapter, source, this, label).value
  }

  private readItems<T>(
    name: string,
    { min, max, probability }: LengthRange,
    fn: (index: number) => T,
    unique: boolean | ((item: T) => unknown),
  ): T[] {
    const items: T[] = []
    const keys = unique ? new Set<unknown>() : undefined
    let duplicates = 0
    let more = true
    while (more && items.length < max) {
      more = this.withSpan(ITEM_LABEL, () => {
        // the value is read also below `min`, so that each item is one part
        if (items.length < min) {
          this.skip()
        } else if (!this.readMore(probability)) {
          return false
        }
        const item = assertNotAsync(fn(items.length), name)
        if (keys) {
          const key = typeof unique === 'function' ? unique(item) : item
          if (keys.has(key)) {
            // without a limit, a function with few different results never ends
            if (++duplicates <= Math.max(3, 2 * items.length)) {
              return true
            }
            if (items.length < min) {
              throw new Error(
                `${name} needs ${min} unique items, but ${items.length + duplicates} calls of the function returned only ${items.length}.`,
              )
            }
            return false
          }
          keys.add(key)
        }
        items.push(item)
        return true
      })
    }
    return items
  }

  // The range of safe integers can have more values than a number can count, so the index is a
  // BigInt.
  private largeInt(min: number, max: number): number {
    const lower = BigInt(min)
    const upper = BigInt(max)
    return Number(bigIntegerAt(lower, upper, this.bigIndex(upper - lower + 1n)))
  }

  // An integer in `[0, count)`. A count of more than 2^32 reads as many raw values as it needs,
  // the first one as the highest bits.
  private bigIndex(count: bigint): bigint {
    if (count <= UINT32_RANGE_BIGINT) {
      return BigInt(this.itemIndex(Number(count)))
    }
    let words = 2
    let size = UINT32_RANGE_BIGINT * UINT32_RANGE_BIGINT
    while (size < count) {
      size *= UINT32_RANGE_BIGINT
      words++
    }
    const bucket = size / count
    const limit = bucket * count
    let value = this.uintWords(words)
    // values above the last full bucket are drawn again, so each result has the same chance
    while (value >= limit) {
      value = this.uintWords(words)
    }
    return value / bucket
  }

  private uintWords(words: number): bigint {
    let value = 0n
    for (let i = 0; i < words; i++) {
      value = (value << 32n) | BigInt(this.uint32())
    }
    return value
  }

  // an integer in `[0, count)`
  private itemIndex(count: number): number {
    if (count === 1) {
      this.skip()
      return 0
    }
    const bucket = Math.floor(UINT32_RANGE / count)
    const limit = bucket * count
    let value = this.uint32()
    while (value >= limit) {
      value = this.uint32()
    }
    return Math.floor(value / bucket)
  }

  // A raw value below the edge cases selects 0 or an interval between two powers of two, so that
  // a smaller raw value gives a float nearer to 0. The next raw values select a uniform float of
  // the interval.
  private magnitudeFloat(min: number, max: number, first: number): number {
    const below = nextDown(max)
    // the exponent of the float nearest to 0 on each side
    const positiveLow = min > 0 ? exponentOf(min) : MIN_EXPONENT
    const negativeLow = max > 0 ? MIN_EXPONENT : exponentOf(-below)
    const step = magnitudeStep(
      first,
      min <= 0 && max > 0,
      below > 0 ? exponentOf(below) - positiveLow + 1 : 0,
      min < 0 ? exponentOf(-min) - negativeLow + 1 : 0,
    )
    if (step === 0) {
      this.skip()
      this.skip()
      return 0
    }
    return step > 0
      ? this.intervalFloat(min, max, positiveLow + step - 1, false)
      : this.intervalFloat(min, max, negativeLow - step - 1, true)
  }

  // The floats from 2^exponent up to below 2^(exponent + 1) are the multiples of `unit` there. Each
  // one in the range has the same chance, and a smaller raw value gives a float nearer to 0.
  private intervalFloat(min: number, max: number, exponent: number, negative: boolean): number {
    const unitExponent = Math.max(exponent - 52, MIN_EXPONENT)
    const unit = 2 ** unitExponent
    // the multiples in the range, from `near` up to below `far` units away from 0
    let near = 2 ** (exponent - unitExponent)
    let far = 2 * near
    if (negative) {
      near = Math.max(near, Math.floor(-max / unit) + 1)
      far = Math.min(far, Math.floor(-min / unit) + 1)
    } else {
      near = Math.max(near, Math.ceil(min / unit))
      far = Math.min(far, Math.ceil(max / unit))
    }
    const value = (near + this.index53(far - near)) * unit
    return negative ? -value : value
  }

  // an integer in `[0, count)` from 53 bits of 2 raw values, for `count` up to 2^53
  private index53(count: number): number {
    const bucket = Math.floor(UINT53_RANGE / count)
    const limit = bucket * count
    let value = this.uint53()
    // values above the last full bucket are drawn again, so each result has the same chance
    while (value >= limit) {
      value = this.uint53()
    }
    return Math.floor(value / bucket)
  }

  // 27 bits of the first raw value and 26 bits of the second one
  private uint53(): number {
    return (this.uint32() >>> 5) * UINT26_RANGE + (this.uint32() >>> 6)
  }

  // A uniform real number of the range, rounded down to a float. The real numbers are the
  // multiples of a power of two `step` away from the start, so each float between two powers of
  // two has the same chance.
  private floatIn(min: number, max: number, range: number): number {
    if (min >= 0 || max <= 0) {
      const step = floatStep(range, 53, MIN_EXPONENT)
      const offset = this.index53(Math.ceil(range / step)) * step
      if (min >= 0) {
        return floorSum(min, offset)
      }
      // a smaller index gives a float nearer to 0, and `max` is not in the range
      const sum = max - offset
      return sumError(max, -offset, sum) <= 0 ? nextDown(sum) : sum
    }
    // The range contains 0. The lowest bit selects the sign, and the other bits the distance
    // from 0, so that a smaller index gives a float nearer to 0. Both sides have the same
    // distances up to `paired`, and only the larger side has the distances above it. Half of
    // `step` is a float, so each distance is a float.
    const step = floatStep(range, 52, MIN_EXPONENT + 1)
    const count = Math.ceil(range / step)
    const bucket = Math.floor(UINT52_RANGE / count)
    const limit = bucket * count
    let index: number
    let second: number
    do {
      index = (this.uint32() >>> 5) * UINT25_RANGE
      second = this.uint32()
      index += second >>> 7
    } while (index >= limit)
    const offset = Math.floor(index / bucket) * step
    const paired = Math.min(max, -min)
    if (offset >= 2 * paired) {
      return max > -min ? floorSum(offset, -paired) : floorSum(paired, -offset)
    }
    const distance = offset / 2
    return (second & 0x40) !== 0 && distance > 0 ? -distance : distance
  }

  private readRaw(used: boolean): number {
    if (used) {
      return this.uint32()
    }
    this.skip()
    return 0
  }

  // A call with a single possible result reads its raw values too, so that a call reads the same count
  // of raw values for each range. A tape records 0 for them, so that the search does not change them.
  protected skip(): void {
    this.uint32()
  }

  protected readMore(probability: number): boolean {
    return this.bool(probability)
  }

  protected withSpan<T>(_label: string, fn: () => T): T {
    return fn()
  }

  // `_label` is for a subclass that needs the path of the fork
  protected createFork(seed: string, _label: string): SeededRandom {
    return new SeededRandom(seed)
  }

  static addFork(source: SeededRandom, label: string): SeededRandom {
    source.forks ??= new Set()
    if (source.forks.has(label)) {
      throw new Error(
        `random.fork("${label}") was already called on the random source with the seed ${source.seed}. Use a different label for each fork.`,
      )
    }
    source.forks.add(label)
    const fork = source.createFork(getForkSeed(source.seed, label), label)
    if (source.tracksForks) {
      fork.tracksForks = true
      source.generator.forks ??= new Map()
      source.generator.forks.set(label, fork.generator)
    }
    if (source._example) {
      fork._example = source._example
      fork.examplePath = [...source.examplePath, label]
    }
    return fork
  }

  static trackForks(source: SeededRandom, track: boolean): void {
    source.tracksForks = track
    if (!track) {
      source.generator.forks = undefined
    }
  }

  static getStates(source: SeededRandom): Map<string, string> {
    const states = new Map([['[]', formatGeneratorState(source.generator)]])
    addForkStates(source.generator, source.seed, [], states)
    return states
  }
}

// The state of xoshiro128**. A source that tracks its forks keeps their states and not the forks,
// because a test can make a fork for each message, and a fork is much larger than its state.
interface GeneratorState {
  s0: number
  s1: number
  s2: number
  s3: number
  forks: Map<string, GeneratorState> | undefined
}

function createGeneratorState(seed: string): GeneratorState {
  let high = typeof seed === 'string' && seed.length === 16 ? parseHex(seed, 0) : -1
  let low = high === -1 ? -1 : parseHex(seed, 8)
  if (low === -1) {
    throw new TypeError(`The seed must be 16 hexadecimal digits, received "${seed}".`)
  }
  // splitmix64 makes the xoshiro128** state from the seed, as the authors of xoshiro recommend.
  // Each step adds 0x9e3779b9_7f4a7c15 to the 64-bit state and mixes it. The comparison
  // carries the overflow of `low` into `high`.
  low += 0x7f4a_7c15
  high = (high + 0x9e37_79b9 + (low > 0xffff_ffff ? 1 : 0)) >>> 0
  low >>>= 0
  mix64(high, low)
  const s0 = mixLow | 0
  const s1 = mixHigh | 0
  low += 0x7f4a_7c15
  high = (high + 0x9e37_79b9 + (low > 0xffff_ffff ? 1 : 0)) >>> 0
  low >>>= 0
  mix64(high, low)
  return { s0, s1, s2: mixLow | 0, s3: mixHigh | 0, forks: undefined }
}

function formatGeneratorState(state: GeneratorState): string {
  return `${state.s0} ${state.s1} ${state.s2} ${state.s3}`
}

function getForkSeed(seed: string, label: string): string {
  return deriveSeed(['fork', seed, label])
}

// a fork that returned no values is left out, so that a run without it has the same states
function addForkStates(
  state: GeneratorState,
  seed: string,
  path: readonly string[],
  states: Map<string, string>,
): void {
  for (const [label, fork] of state.forks ?? []) {
    const forkSeed = getForkSeed(seed, label)
    const forkPath = [...path, label]
    const forkState = formatGeneratorState(fork)
    if (forkState !== formatGeneratorState(createGeneratorState(forkSeed))) {
      states.set(JSON.stringify(forkPath), forkState)
    }
    addForkStates(fork, forkSeed, forkPath, states)
  }
}

// The index 0 gives the integer nearest to 0. If the range contains 0, the order is
// 0, 1, -1, 2, -2 and so on, until one side ends.
function integerAt(min: number, max: number, index: number): number {
  if (min >= 0) {
    return min + index
  }
  if (max <= 0) {
    // `+ 0` turns a `max` of -0 into 0
    return max - index + 0
  }
  if (index === 0) {
    return 0
  }
  const paired = Math.min(max, -min)
  if (index > 2 * paired) {
    return max > -min ? index - paired : paired - index
  }
  const distance = Math.ceil(index / 2)
  return (index & 1) === 1 ? distance : -distance
}

interface LengthRange {
  min: number
  max: number
  // the chance of one more item after `min`
  probability: number
}

function getLengthRange(name: string, options: RandomLengthOptions): LengthRange {
  const { min = 0, max = Number.POSITIVE_INFINITY } = options
  if (
    !Number.isSafeInteger(min) ||
    min < 0 ||
    !(Number.isSafeInteger(max) || max === Number.POSITIVE_INFINITY) ||
    max < min
  ) {
    throw new RangeError(
      `${name} expects integers with 0 <= min <= max, received ${min} and ${max}.`,
    )
  }
  // the mean length that Hypothesis uses for its lists
  const average = Math.min(Math.max(min + 5, 2 * min), (min + max) / 2)
  return { min, max, probability: getMoreProbability(average - min, max - min) }
}

// the characters of `string`: the first one is the simplest result
function getUnits(alphabet: string | readonly string[] | undefined): readonly string[] {
  if (alphabet === undefined) {
    // from the space to `~`
    return (asciiUnits ??= Array.from({ length: 95 }, (_, index) =>
      String.fromCharCode(32 + index),
    ))
  }
  if (Array.isArray(alphabet)) {
    if (!alphabet.length) {
      throw new RangeError('random.string() cannot make a string from an empty alphabet.')
    }
    alphabet.forEach((unit, index) => {
      if (typeof unit !== 'string') {
        throw new TypeError(
          `random.string() expects strings in the alphabet, received ${unit === null ? 'null' : typeof unit} at index ${index}.`,
        )
      }
      if (unit === '') {
        throw new RangeError(
          `random.string() expects characters of the alphabet that are not empty, received an empty string at index ${index}.`,
        )
      }
    })
    return alphabet
  }
  if (typeof alphabet !== 'string') {
    throw new TypeError(
      `random.string() expects a string or an array of strings as the alphabet, received ${alphabet === null ? 'null' : typeof alphabet}.`,
    )
  }
  if (alphabet === '') {
    throw new RangeError('random.string() cannot make a string from an empty alphabet.')
  }
  // split by code point, because a character such as an emoji can have 2 code units
  return Array.from(alphabet)
}

// The chance of one more item after `min`, so that `many` returns `extra` more items on average.
// The count of these items is geometric, and `limit` cuts it.
function getMoreProbability(extra: number, limit: number): number {
  if (extra <= 0) {
    return 0
  }
  if (limit === Number.POSITIVE_INFINITY) {
    return extra / (extra + 1)
  }
  if (extra >= limit) {
    return 1
  }
  // the average count for a chance `p` is `p + p^2 + ... + p^limit`, which grows with `p`
  let low = 0
  let high = 1
  for (let i = 0; i < 52; i++) {
    const p = (low + high) / 2
    if ((p * (1 - p ** limit)) / (1 - p) < extra) {
      low = p
    } else {
      high = p
    }
  }
  return (low + high) / 2
}

function bigIntegerAt(min: bigint, max: bigint, index: bigint): bigint {
  if (min >= 0n) {
    return min + index
  }
  if (max <= 0n) {
    return max - index
  }
  const paired = max < -min ? max : -min
  if (index > 2n * paired) {
    return max > -min ? index - paired : paired - index
  }
  const distance = (index + 1n) / 2n
  return (index & 1n) === 1n ? distance : -distance
}

// The edges are ordered by their distance from 0, so that a smaller offset gives a simpler
// edge: 0, 1 and -1 if the range contains them, then `min` and `max`.
function integerEdge(min: number, max: number, offset: number): number {
  let count = 0
  if (min <= 0 && max >= 0) {
    edges[count++] = 0
  }
  if (min <= 1 && max >= 1) {
    edges[count++] = 1
  }
  if (min <= -1 && max >= -1) {
    edges[count++] = -1
  }
  const near = max <= -min ? max : min
  const far = near === max ? min : max
  if (near > 1 || near < -1) {
    edges[count++] = near
  }
  if (far !== near && (far > 1 || far < -1)) {
    edges[count++] = far
  }
  return edges[Math.floor((offset * count) / EDGE_RANGE)]
}

// the edges of `integerEdge` for a BigInt range
function bigIntegerEdge(min: bigint, max: bigint, offset: number): bigint {
  const values: bigint[] = []
  for (const value of [0n, 1n, -1n]) {
    if (min <= value && max >= value) {
      values.push(value)
    }
  }
  const near = max <= -min ? max : min
  const far = near === max ? min : max
  if (near > 1n || near < -1n) {
    values.push(near)
  }
  if (far !== near && (far > 1n || far < -1n)) {
    values.push(far)
  }
  return values[Math.floor((offset * values.length) / EDGE_RANGE)]
}

function formatBigIntArgument(value: unknown): string {
  return typeof value === 'bigint' ? `${value}n` : String(value)
}

// The result is 0 for 0, `step + 1` for the positive interval `step` and `-(step + 1)` for the
// negative one. The intervals are ordered by their distance from 0, positive before negative.
function magnitudeStep(raw: number, zero: boolean, positives: number, negatives: number): number {
  let index = Math.floor((raw * ((zero ? 1 : 0) + positives + negatives)) / EDGE_START)
  if (zero) {
    if (index === 0) {
      return 0
    }
    index--
  }
  // both sides take turns until the smaller side ends
  const paired = Math.min(positives, negatives)
  const negative = index < 2 * paired ? (index & 1) === 1 : negatives > positives
  const step = index < 2 * paired ? index >>> 1 : index - paired
  return negative ? -(step + 1) : step + 1
}

// The edges in `[min, max)`, ordered by their distance from 0, positive before negative. -0 is an
// edge only if `min` is negative or -0. This runs only for an edge case, so the array is new for
// each call.
function floatEdge(min: number, max: number, offset: number): number {
  const values: number[] = []
  for (const value of [...FLOAT_EDGES, min, nextDown(max)]) {
    if (
      value >= min &&
      value < max &&
      (isNegative(min) || !isNegative(value)) &&
      !values.some((other) => Object.is(other, value))
    ) {
      values.push(value)
    }
  }
  values.sort((a, b) => Math.abs(a) - Math.abs(b) || Number(isNegative(a)) - Number(isNegative(b)))
  return values[Math.floor((offset * values.length) / EDGE_RANGE)]
}

function isNegative(value: number): boolean {
  return value < 0 || Object.is(value, -0)
}

// the integer `e` with `2^e <= value < 2^(e + 1)`, for a finite `value` above 0
function exponentOf(value: number): number {
  const view = (floatView ??= new DataView(new ArrayBuffer(8)))
  view.setFloat64(0, value)
  const biased = view.getUint16(0) >>> 4
  // a subnormal float times 2^52 is a normal float
  return biased > 0 ? biased - 1023 : exponentOf(value * 2 ** 52) - 52
}

// the smallest power of two `step` with `range / step` at most 2^bits, and at least 2^minExponent
function floatStep(range: number, bits: number, minExponent: number): number {
  // calls often repeat the same range
  if (range !== lastStepRange || bits !== lastStepBits) {
    const exponent = exponentOf(range)
    lastStepRange = range
    lastStepBits = bits
    lastStep =
      2 ** Math.max(range === 2 ** exponent ? exponent - bits : exponent + 1 - bits, minExponent)
  }
  return lastStep
}

// the largest float at most `a + b`
function floorSum(a: number, b: number): number {
  const sum = a + b
  return sumError(a, b, sum) < 0 ? nextDown(sum) : sum
}

// `a + b - sum` without rounding, where `sum` is `a + b` rounded
function sumError(a: number, b: number, sum: number): number {
  const virtual = sum - a
  return a - (sum - virtual) + (b - virtual)
}

// the largest float below `value`
function nextDown(value: number): number {
  if (value === 0) {
    return -Number.MIN_VALUE
  }
  const view = (floatView ??= new DataView(new ArrayBuffer(8)))
  view.setFloat64(0, value)
  // the bits of a positive float grow with its value, the bits of a negative float shrink
  const bits = view.getBigUint64(0)
  view.setBigUint64(0, value > 0 ? bits - 1n : bits + 1n)
  return view.getFloat64(0)
}

function rotateLeft(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits))
}

// The output function of splitmix64:
//   value ^= value >> 30; value *= 0xbf58476d1ce4e5b9
//   value ^= value >> 27; value *= 0x94d049bb133111eb
//   value ^= value >> 31
// On halves, the lower half of `value >> n` is `(low >>> n) | (high << (32 - n))`.
function mix64(high: number, low: number): void {
  low = (low ^ ((low >>> 30) | (high << 2))) >>> 0
  high = (high ^ (high >>> 30)) >>> 0
  multiply64(high, low, 0xbf58_476d, 0x1ce4_e5b9)
  high = mixHigh
  low = mixLow
  low = (low ^ ((low >>> 27) | (high << 5))) >>> 0
  high = (high ^ (high >>> 27)) >>> 0
  multiply64(high, low, 0x94d0_49bb, 0x1331_11eb)
  high = mixHigh
  low = mixLow
  mixLow = (low ^ ((low >>> 31) | (high << 1))) >>> 0
  mixHigh = (high ^ (high >>> 31)) >>> 0
}

// Multiplies two 64-bit values modulo 2^64:
//   (high * 2^32 + low) * (factorHigh * 2^32 + factorLow)
//     = low * factorLow + (high * factorLow + low * factorHigh) * 2^32 (modulo 2^64)
// The second term needs only its lower 32 bits (`Math.imul`). The first one also needs its
// upper 32 bits, which carry into `high`.
function multiply64(high: number, low: number, factorHigh: number, factorLow: number): void {
  // the upper 32 bits of `low * factorLow`, from 16-bit parts, so that no value exceeds 2^53
  const low0 = low & 0xffff
  const low1 = low >>> 16
  const factor0 = factorLow & 0xffff
  const factor1 = factorLow >>> 16
  const middle = low1 * factor0 + ((low0 * factor0) >>> 16)
  const middle2 = low0 * factor1 + (middle & 0xffff)
  const carry = low1 * factor1 + (middle >>> 16) + (middle2 >>> 16)
  mixLow = Math.imul(low, factorLow) >>> 0
  mixHigh = (carry + Math.imul(high, factorLow) + Math.imul(low, factorHigh)) >>> 0
}

function toHex(value: number): string {
  const hex = getHexBytes()
  return (
    hex[value >>> 24] + hex[(value >>> 16) & 0xff] + hex[(value >>> 8) & 0xff] + hex[value & 0xff]
  )
}

function getHexBytes(): string[] {
  return (hexBytes ??= Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0')))
}
