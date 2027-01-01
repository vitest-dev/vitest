import type { RandomSource } from '@vitest/utils/random-source'
import v8 from 'node:v8'
import vm from 'node:vm'
import {
  addRandomAdapter,
  createRandomSource,
  deriveSeed,
  forkVitestRandom,
  getRandomStates,
  trackRandomStates,
} from '@vitest/utils/random-source'
import { describe, expect, test } from 'vitest'

// node exposes no public gc hook, but the flag can be flipped just long
// enough to grab one from a throwaway context
v8.setFlagsFromString('--expose-gc')
const gc = vm.runInNewContext('gc')
v8.setFlagsFromString('--no-expose-gc')

const RUN_SEED = '0000000000000000'
// the first raw value of this seed is 0
const FIRST_VALUE_ZERO = 'f8364607e9c949bd'
// `int` and `float` return an edge case for raw values from here
const EDGE_START = 15 * 2 ** 28

// a source that returns these raw values, and then zeros
function replay(values: number[]) {
  const random = createRandomSource(RUN_SEED)
  let index = 0
  random.uint32 = () => values[index++] ?? 0
  return random
}

function countValues<T>(draws: number, draw: () => T): Map<T, number> {
  const counts = new Map<T, number>()
  for (let i = 0; i < draws; i++) {
    const value = draw()
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return counts
}

describe('deriveSeed', () => {
  test('returns the same seed in every version', () => {
    expect(deriveSeed(['a'])).toBe('445ab848a46dc1fc')
    expect(deriveSeed(['run', 'src/raft.test.ts', 'one leader per term'])).toBe('8c5741ed0c57a7bf')
    expect(deriveSeed(['test', 'src/i18n.test.ts', 'formats 日本語 and 😀'])).toBe(
      '7a2276ae25ed5e1c',
    )
    // a part longer than 2^16 code units
    expect(deriveSeed([JSON.stringify(Array.from({ length: 20_000 }, (_, i) => i))])).toBe(
      '3736a417c392b1fc',
    )
  })

  test('the boundaries between the parts change the seed', () => {
    expect(deriveSeed([RUN_SEED, 'web', 'src/raft.test.ts'])).not.toBe(
      deriveSeed([RUN_SEED, 'websrc', '/raft.test.ts']),
    )
  })
})

describe('createRandomSource', () => {
  test('returns the same values in every version', () => {
    const random = createRandomSource(RUN_SEED)
    // values from the reference C code of splitmix64 and xoshiro128**
    expect(Array.from({ length: 6 }, () => random.uint32())).toEqual([
      3737715805, 2584255861, 2876756834, 3286328325, 1553311962, 1625202774,
    ])
  })

  test('float() takes 53 bits from 2 raw values', () => {
    const raw = createRandomSource(RUN_SEED)
    const high = raw.uint32() >>> 5
    const low = raw.uint32() >>> 6
    expect(createRandomSource(RUN_SEED).float()).toBe((high * 2 ** 26 + low) / 2 ** 53)
  })

  test('accepts upper case seeds', () => {
    const random = createRandomSource('0123456789ABCDEF')
    expect(random.seed).toBe('0123456789abcdef')
    expect(random.uint32()).toBe(createRandomSource('0123456789abcdef').uint32())
  })

  test('rejects seeds that are not 16 hexadecimal digits', () => {
    expect(() => createRandomSource('1234')).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The seed must be 16 hexadecimal digits, received "1234".]`,
    )
    expect(() => createRandomSource('0x23456789abcdef')).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The seed must be 16 hexadecimal digits, received "0x23456789abcdef".]`,
    )
  })

  test('int() gives each integer the same chance', () => {
    const random = createRandomSource(RUN_SEED)
    const counts = countValues(60_000, () => random.int(1, 6))
    expect([...counts.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6])
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(9_500)
      expect(count).toBeLessThan(10_500)
    }
    expect(createRandomSource(RUN_SEED).int(0, 9)).toBe(
      createRandomSource(RUN_SEED).pick([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
    )
  })

  test('int() with `edgeCases` returns an edge case in 1 of 16 calls, for each size of the range', () => {
    const random = createRandomSource(RUN_SEED)
    const counts = countValues(64_000, () => random.int(1, 6, { edgeCases: true }))
    expect([...counts.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6])
    // 1 and 6 are the edge cases: (15/16) / 6 + (1/16) / 2 of the calls
    for (const edge of [1, 6]) {
      expect(counts.get(edge)).toBeGreaterThan(11_500)
      expect(counts.get(edge)).toBeLessThan(12_500)
    }
    for (const value of [2, 3, 4, 5]) {
      expect(counts.get(value)).toBeGreaterThan(9_500)
      expect(counts.get(value)).toBeLessThan(10_500)
    }

    const { MIN_SAFE_INTEGER: lowest, MAX_SAFE_INTEGER: highest } = Number
    const ranges = [
      [0, 2 ** 31 - 1],
      [-(2 ** 31), 2 ** 31 - 1],
      [lowest, highest],
    ]
    for (const [min, max] of ranges) {
      const edges = new Set([min, max, 0, 1, -1])
      let count = 0
      for (let i = 0; i < 64_000; i++) {
        count += edges.has(random.int(min, max, { edgeCases: true })) ? 1 : 0
      }
      expect(count).toBeGreaterThan(3_700)
      expect(count).toBeLessThan(4_300)
    }
  })

  test('int() orders the integers by their distance from 0', () => {
    const indexes = (min: number, max: number) => {
      const bucket = Math.floor(2 ** 32 / (max - min + 1))
      return Array.from({ length: max - min + 1 }, (_, index) =>
        replay([index * bucket]).int(min, max),
      )
    }
    expect(indexes(-3, 5)).toEqual([0, 1, -1, 2, -2, 3, -3, 4, 5])
    expect(indexes(-5, 2)).toEqual([0, 1, -1, 2, -2, -3, -4, -5])
    expect(indexes(3, 6)).toEqual([3, 4, 5, 6])
    expect(indexes(-6, -3)).toEqual([-3, -4, -5, -6])
    expect(Object.is(replay([0]).int(-5, -0), 0)).toBe(true)
  })

  test('int() and float() with `edgeCases` return edge cases for the top raw values, ordered by their distance from 0', () => {
    const options = { edgeCases: true }
    const edges = (count: number, read: (random: ReturnType<typeof replay>) => number) =>
      Array.from({ length: count }, (_, index) =>
        read(replay([EDGE_START + Math.ceil((index * 2 ** 28) / count)])),
      )
    expect(edges(5, (random) => random.int(-3, 5, options))).toEqual([0, 1, -1, -3, 5])
    expect(edges(2, (random) => random.int(1, 6, options))).toEqual([1, 6])
    expect(edges(8, (random) => random.float(-2, 3, options))).toEqual([
      0,
      -0,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
      Number.EPSILON,
      -Number.EPSILON,
      -2,
      2.9999999999999996,
    ])
    expect(edges(4, (random) => random.float(0, 1, options))).toEqual([
      0,
      Number.MIN_VALUE,
      Number.EPSILON,
      0.9999999999999999,
    ])
    expect(edges(2, (random) => random.float(-10, -1, options))).toEqual([-1.0000000000000002, -10])
    expect(
      edges(10, (random) => random.float(-Number.MAX_VALUE, Number.MAX_VALUE, options)),
    ).toEqual([
      0,
      -0,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
      Number.EPSILON,
      -Number.EPSILON,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
      1.7976931348623155e308,
      -Number.MAX_VALUE,
    ])
    // the first raw value of `int` selects the edge case, and the second one the integer
    expect(replay([EDGE_START - 1, 0]).int(1, 6, options)).toBe(1)
    expect(replay([0, 2 ** 32 - 5]).int(1, 6, options)).toBe(6)
    expect(replay([EDGE_START, 2 ** 31]).int(1, 6, options)).toBe(1)
    // without the option, the top raw values give the same results as the other raw values
    expect(replay([EDGE_START]).int(0, 2)).toBe(2)
    expect(replay([EDGE_START]).int(0, 2 ** 32 - 1)).toBe(EDGE_START)
    expect(replay([EDGE_START]).float(0, 1)).toBe(15 / 16)
    expect(replay([EDGE_START]).pick(['leader', 'follower', 'candidate'])).toBe('candidate')
  })

  test('int() supports a range of one value and a range of 2^32 values', () => {
    expect(createRandomSource(RUN_SEED).int(7, 7)).toBe(7)
    expect(createRandomSource(RUN_SEED).int(0, 2 ** 32 - 1)).toBe(3737715805)
  })

  test('int() rejects invalid ranges', () => {
    const random = createRandomSource(RUN_SEED)
    expect(() => random.int(1.5, 2)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.int() expects safe integers with min <= max, received 1.5 and 2.]`,
    )
    expect(() => random.int(3, 1)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.int() expects safe integers with min <= max, received 3 and 1.]`,
    )
  })

  test('int() supports each range of safe integers, with 2 raw values above 2^32 values', () => {
    const { MIN_SAFE_INTEGER: lowest, MAX_SAFE_INTEGER: highest } = Number
    const now = Date.UTC(2026, 10, 23)
    // raw values of 0 give the integer nearest to 0
    expect(replay([]).int(0, now)).toBe(0)
    expect(replay([]).int(1e12, 2e12)).toBe(1e12)
    expect(replay([]).int(-2e12, -1e12)).toBe(-1e12)
    expect(replay([]).int(lowest, highest)).toBe(0)
    // the full range has 1024 raw values for each integer, in the order 0, 1, -1, 2, -2
    expect(replay([0, 1023]).int(lowest, highest)).toBe(0)
    expect(replay([0, 1024]).int(lowest, highest)).toBe(1)
    expect(replay([0, 2048]).int(lowest, highest)).toBe(-1)
    expect(replay([1, 0]).int(lowest, highest)).toBe(-(2 ** 21))
    expect(replay([2 ** 32 - 1, 2 ** 32 - 2049]).int(lowest, highest)).toBe(highest)
    expect(replay([2 ** 32 - 1, 2 ** 32 - 1025]).int(lowest, highest)).toBe(lowest)
    // the last raw values have no full group of 1024, so they are drawn again
    expect(replay([2 ** 32 - 1, 2 ** 32 - 1]).int(lowest, highest)).toBe(0)

    const random = createRandomSource(RUN_SEED)
    let aboveUint32 = 0
    for (let i = 0; i < 1_000; i++) {
      const value = random.int(0, now)
      expect(Number.isSafeInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(now)
      aboveUint32 += value > 2 ** 32 ? 1 : 0
    }
    // 2^32 is 0.2% of the range
    expect(aboveUint32).toBeGreaterThan(990)
  })

  test('bigint() returns the same integers as int() for a range of safe integers', () => {
    const { MIN_SAFE_INTEGER: lowest, MAX_SAFE_INTEGER: highest } = Number
    const ranges = [
      [7, 7],
      [1, 6],
      [-3, 5],
      [0, 2 ** 32 - 1],
      [lowest, highest],
    ]
    for (const [min, max] of ranges) {
      const random = createRandomSource(RUN_SEED)
      const big = createRandomSource(RUN_SEED)
      for (let i = 0; i < 100; i++) {
        expect(big.bigint(BigInt(min), BigInt(max))).toBe(BigInt(random.int(min, max)))
      }
    }
  })

  test('bigint() supports a range above 2^64, with as many raw values as it needs', () => {
    const min = -(2n ** 100n)
    const max = 2n ** 100n
    const random = createRandomSource(RUN_SEED)
    let above64 = 0
    for (let i = 0; i < 1_000; i++) {
      const value = random.bigint(min, max)
      expect(value).toBeGreaterThanOrEqual(min)
      expect(value).toBeLessThanOrEqual(max)
      above64 += value > 2n ** 64n || value < -(2n ** 64n) ? 1 : 0
    }
    expect(above64).toBeGreaterThan(990)
    // a range of 2^96 values reads 3 raw values, the first one as the highest bits
    expect(replay([]).bigint(0n, 2n ** 96n - 1n)).toBe(0n)
    expect(replay([0, 0, 1]).bigint(0n, 2n ** 96n - 1n)).toBe(1n)
    expect(replay([1, 0, 0]).bigint(0n, 2n ** 96n - 1n)).toBe(2n ** 64n)
    // one more value needs a 4th raw value
    const extra = replay([0, 0, 0, 0, 42])
    expect(extra.bigint(0n, 2n ** 96n)).toBe(0n)
    expect(extra.uint32()).toBe(42)
    // the raw values above the last full bucket are drawn again
    const max32 = 2 ** 32 - 1
    expect(replay([max32, max32, max32]).bigint(0n, 2n ** 64n)).toBe(0n)
  })

  test('bigint() orders the integers by their distance from 0', () => {
    const big = 2n ** 80n
    const bucket = 2n ** 96n / (2n * big + 1n)
    const at = (index: bigint) => {
      const raw = index * bucket
      return replay([
        Number((raw >> 64n) & 0xffffffffn),
        Number((raw >> 32n) & 0xffffffffn),
        Number(raw & 0xffffffffn),
      ]).bigint(-big, big)
    }
    expect([0n, 1n, 2n, 3n, 4n].map(at)).toEqual([0n, 1n, -1n, 2n, -2n])
    expect(at(2n * big)).toBe(-big)
    expect(at(2n * big - 1n)).toBe(big)
    expect(replay([]).bigint(big, 2n * big)).toBe(big)
    expect(replay([]).bigint(-2n * big, -big)).toBe(-big)
  })

  test('bigint() with `edgeCases` returns an edge case for the top raw values, ordered by their distance from 0', () => {
    const options = { edgeCases: true }
    const edges = (count: number, min: bigint, max: bigint) =>
      Array.from({ length: count }, (_, index) =>
        replay([EDGE_START + Math.ceil((index * 2 ** 28) / count)]).bigint(min, max, options),
      )
    expect(edges(5, -(2n ** 70n), 2n ** 80n)).toEqual([0n, 1n, -1n, -(2n ** 70n), 2n ** 80n])
    expect(edges(2, 2n ** 70n, 2n ** 80n)).toEqual([2n ** 70n, 2n ** 80n])
    expect(edges(2, -1n, 0n)).toEqual([0n, -1n])
    expect(replay([EDGE_START - 1]).bigint(5n, 10n, options)).toBe(5n)

    const random = createRandomSource(RUN_SEED)
    const min = -(2n ** 100n)
    const max = 2n ** 90n
    const all = new Set([min, max, 0n, 1n, -1n])
    let count = 0
    for (let i = 0; i < 64_000; i++) {
      count += all.has(random.bigint(min, max, options)) ? 1 : 0
    }
    expect(count).toBeGreaterThan(3_700)
    expect(count).toBeLessThan(4_300)
  })

  test('bigint() rejects invalid arguments', () => {
    const random = createRandomSource(RUN_SEED)
    // @ts-expect-error the arguments are BigInts
    expect(() => random.bigint(1, 2n)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.bigint() expects BigInts with min <= max, received 1 and 2n.]`,
    )
    expect(() => random.bigint(3n, 1n)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.bigint() expects BigInts with min <= max, received 3n and 1n.]`,
    )
    // @ts-expect-error the option is a boolean
    expect(() => random.bigint(0n, 1n, { edgeCases: 'yes' })).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.bigint() expects a boolean "edgeCases" option, received "yes".]`,
    )
  })

  test('float() returns values in [min, max)', () => {
    const random = createRandomSource(RUN_SEED)
    for (let i = 0; i < 1_000; i++) {
      const value = random.float(-2, 3)
      expect(value).toBeGreaterThanOrEqual(-2)
      expect(value).toBeLessThan(3)
    }
    expect(() => random.float(1, Number.POSITIVE_INFINITY)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.float() expects finite numbers with min <= max, received 1 and Infinity.]`,
    )
  })

  test('float() returns a value in [0, 1) without arguments', () => {
    const random = createRandomSource(RUN_SEED)
    const explicit = createRandomSource(RUN_SEED)
    for (let i = 0; i < 1_000; i++) {
      const value = random.float()
      expect(value).toBe(explicit.float(0, 1))
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
    }
    expect(random.float(0.5)).toBe(explicit.float(0.5, 1))
    expect(random.float(undefined, 10)).toBe(explicit.float(0, 10))
    // `min` is above the default of `max`
    expect(() => random.float(2)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.float() expects finite numbers with min <= max, received 2 and 1.]`,
    )
    // code that accepts a function like `Math.random` calls it without arguments
    const { float } = createRandomSource(RUN_SEED)
    expect(float()).toBe(createRandomSource(RUN_SEED).float(0, 1))
  })

  test('int() and float() reject an `edgeCases` option that is not a boolean', () => {
    const random = createRandomSource(RUN_SEED)
    // @ts-expect-error the option is a boolean
    expect(() => random.int(0, 1, { edgeCases: 'yes' })).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.int() expects a boolean "edgeCases" option, received "yes".]`,
    )
    // @ts-expect-error the option is a boolean
    expect(() => random.float(0, 1, { edgeCases: 1 })).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.float() expects a boolean "edgeCases" option, received 1.]`,
    )
  })

  test('float() returns values below 0 as often as values above 0 at the same distance', () => {
    const random = createRandomSource(RUN_SEED)
    let negative = 0
    let nearZero = 0
    for (let i = 0; i < 64_000; i++) {
      const value = random.float(-2, 3)
      if (value < 0) {
        negative++
      }
      if (value > -1 && value < 1) {
        nearZero++
      }
    }
    // 2/5 of the calls
    for (const count of [negative, nearZero]) {
      expect(count).toBeGreaterThan(25_100)
      expect(count).toBeLessThan(26_100)
    }
  })

  test('float() orders the floats by their distance from 0, with the sign in the lowest bit', () => {
    // the high 27 bits of the index come from the first raw value, the low 26 bits from bit 6
    // of the second raw value
    expect(replay([]).float(-2, 3)).toBe(0)
    expect(Object.is(replay([0, 2 ** 6]).float(-2, 3), 0)).toBe(true)
    const small = replay([2 ** 10, 0]).float(-2, 3)
    expect(small).toBeGreaterThan(0)
    expect(replay([2 ** 10, 2 ** 6]).float(-2, 3)).toBe(-small)
    expect(replay([2 ** 20, 0]).float(-2, 3)).toBeGreaterThan(small)
    // only the larger side has the distances above 2
    expect(replay([2 ** 32 - 1, 0]).float(-2, 3)).toBeGreaterThan(2.99)
    expect(replay([2 ** 32 - 1, 0]).float(-3, 2)).toBeLessThan(-2.99)
  })

  test('float() of a range below 0 starts at the float nearest to 0', () => {
    // `max` is not a possible result
    expect(replay([]).float(-10, -1)).toBe(-1.0000000000000002)
    expect(replay([]).float(-10, 0)).toBe(-Number.MIN_VALUE)
    const small = replay([2 ** 10, 0]).float(-10, -1)
    expect(small).toBeLessThan(-1.0000000000000002)
    expect(replay([2 ** 20, 0]).float(-10, -1)).toBeLessThan(small)
    expect(replay([2 ** 32 - 1, 2 ** 32 - 1]).float(-10, -1)).toBeLessThan(-9.99)

    const random = createRandomSource(RUN_SEED)
    for (const edgeCases of [false, true]) {
      for (let i = 0; i < 1_000; i++) {
        const value = random.float(-10, -1, { edgeCases })
        expect(value).toBeGreaterThanOrEqual(-10)
        expect(value).toBeLessThan(-1)
      }
    }
  })

  test('float() never returns max when the range is small compared to min', () => {
    const random = createRandomSource(RUN_SEED)
    // 2 ** 53 + 2 is the next float after 2 ** 53
    const values = new Set(Array.from({ length: 100 }, () => random.float(2 ** 53, 2 ** 53 + 2)))
    expect([...values]).toEqual([2 ** 53])
  })

  test('float() returns min if min equals max', () => {
    const random = createRandomSource(RUN_SEED)
    expect(random.float(5, 5)).toBe(5)
  })

  test('float() accepts a range above Number.MAX_VALUE', () => {
    const random = createRandomSource(RUN_SEED)
    const max = Number.MAX_VALUE
    const values = Array.from({ length: 1_000 }, () => random.float(-max, max))
    expect(values.every((value) => Number.isFinite(value) && value >= -max && value < max)).toBe(
      true,
    )
    expect(values.some((value) => value < 0)).toBe(true)
    expect(values.some((value) => value > 0)).toBe(true)
    expect(values.slice(0, 4)).toMatchInlineSnapshot(`
      [
        -1.5644510335277129e+308,
        1.2040897392600955e+308,
        -6.501512195483376e+307,
        1.3647917991900633e+308,
      ]
    `)
    // only the larger side has the distances above the smaller bound
    const below = Array.from({ length: 1_000 }, () => random.float(-max, max / 1.5))
    expect(below.every((value) => value >= -max && value < max / 1.5)).toBe(true)
    expect(below.some((value) => value < -max / 1.5)).toBe(true)
    const above = Array.from({ length: 1_000 }, () => random.float(-max / 1.5, max))
    expect(above.every((value) => value >= -max / 1.5 && value < max)).toBe(true)
    expect(above.some((value) => value > max / 1.5)).toBe(true)
  })

  test('float() stays in range for subnormal bounds', () => {
    const random = createRandomSource(RUN_SEED)
    const unit = Number.MIN_VALUE
    const valuesIn = (min: number, max: number) => {
      const values = Array.from(
        { length: 1_000 },
        () => random.float(min * unit, max * unit) / unit,
      )
      return [...new Set(values)].sort((a, b) => a - b)
    }
    expect(valuesIn(-3, 2)).toMatchInlineSnapshot(`
      [
        -3,
        -2,
        -1,
        0,
        1,
      ]
    `)
    expect(valuesIn(-11, 7)).toMatchInlineSnapshot(`
      [
        -11,
        -10,
        -9,
        -8,
        -7,
        -6,
        -5,
        -4,
        -3,
        -2,
        -1,
        0,
        1,
        2,
        3,
        4,
        5,
        6,
      ]
        `)
  })

  test('float() with `edgeCases` gives each interval between two powers of two the same chance', () => {
    const random = createRandomSource(RUN_SEED)
    const options = { edgeCases: true }
    let huge = 0
    let tiny = 0
    let subnormal = 0
    for (let i = 0; i < 10_000; i++) {
      const value = Math.abs(random.float(-Number.MAX_VALUE, Number.MAX_VALUE, options))
      huge += value > 1e300 ? 1 : 0
      tiny += value > 0 && value < 1e-300 ? 1 : 0
      subnormal += value > 0 && value < 2 ** -1022 ? 1 : 0
    }
    // 2 * 2098 intervals and 0: about 2 * 27.5 of them are above 1e300, 2 * 77.3 below 1e-300 and
    // 2 * 52 subnormal, so about 123, 346 and 232 of the values, plus about 125 edge cases each
    expect({ huge, tiny, subnormal }).toMatchInlineSnapshot(`
      {
        "huge": 249,
        "subnormal": 340,
        "tiny": 426,
      }
    `)

    // the exponents of [0, 1) are -1074 to -1, and each quarter of them has a quarter of the floats
    const quarters = [0, 0, 0, 0]
    for (let i = 0; i < 20_000; i++) {
      const value = random.float(0, 1, options)
      if (value > 0) {
        quarters[Math.min(3, Math.floor(-Math.log2(value) / 268.5))]++
      }
    }
    for (const count of quarters) {
      // about 4700, and the edge cases add about 625 to the quarter nearest to 1 and 310 to the
      // quarter nearest to 0
      expect(count).toBeGreaterThan(4_400)
      expect(count).toBeLessThan(5_600)
    }

    // the intervals start at the exponent of `min`, so about 4 of the 11 intervals are below 1e7
    const values = Array.from({ length: 10_000 }, () => random.float(1e6, 1e9, options))
    expect(values.filter((value) => value < 1e7).length).toBeGreaterThan(2_500)
    const fractions = Array.from({ length: 10_000 }, () => random.float(0, 1, options))
    expect(fractions.filter((value) => value < 1e-300).length).toBeGreaterThan(500)
  })

  test('float() with `edgeCases` returns finite values in [min, max), also for a range above Number.MAX_VALUE', () => {
    const random = createRandomSource(RUN_SEED)
    const ranges = [
      [0, 1],
      [-0, 1],
      [1e6, 1e9],
      [-10, -1],
      [-10, 0],
      [-1e-310, Number.MIN_VALUE],
      [0, Number.MIN_VALUE],
      [1.5, 1.5000001],
      [-3, 2 ** 1000],
      [-Number.MAX_VALUE, Number.MAX_VALUE],
      [-1, 0],
      [-1, 1],
      [-0.5, 0.25],
      [-(2 ** 1023), 2 ** 1023],
    ]
    for (const [min, max] of ranges) {
      for (let i = 0; i < 4_000; i++) {
        const value = random.float(min, max, { edgeCases: true })
        expect(value).toBeGreaterThanOrEqual(min)
        expect(value).toBeLessThan(max)
        // -0 only if min is negative or -0
        if (Object.is(value, -0)) {
          expect(min < 0 || Object.is(min, -0)).toBe(true)
        }
      }
    }
    expect(random.float(5, 5, { edgeCases: true })).toBe(5)
  })

  test('float() with `edgeCases` orders the intervals by their distance from 0, positive before negative', () => {
    const options = { edgeCases: true }
    // 0, then 1074 + 2 + 1 intervals above 0 and 1074 + 1 + 1 below 0, below the edge cases
    const count = 1 + 1077 + 1076
    const at = (index: number, ...rest: number[]) =>
      replay([Math.ceil((index * EDGE_START) / count), ...rest]).float(-3, 5, options)
    expect(Array.from({ length: 5 }, (_, index) => at(index))).toEqual([
      0,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
      2 * Number.MIN_VALUE,
      -2 * Number.MIN_VALUE,
    ])
    expect([at(2 * 1074 + 1), at(2 * 1074 + 2), at(count - 1)]).toEqual([1, -1, 4])
    // the next raw values select the float of the interval
    expect(at(2 * 1074 + 3, 2 ** 31, 0)).toBe(3)
    expect(at(2 * 1074 + 2, 2 ** 31, 0)).toBe(-1.5)
    // without 0 in the range, the first float is the one nearest to 0
    expect(replay([]).float(-Number.MAX_VALUE, Number.MAX_VALUE, options)).toBe(0)
    expect(replay([]).float(1e6, 1e9, options)).toBe(1e6)
    expect(replay([]).float(-10, -1, options)).toBe(-1.0000000000000002)
  })

  test('float() with `edgeCases` gives each float of an interval the same chance', () => {
    const options = { edgeCases: true }
    // the intervals of float(-3, 5) as in the test above, then 53 bits that select the float
    const count = 1 + 1077 + 1076
    const at = (index: number, bits: number) =>
      replay([
        Math.ceil((index * EDGE_START) / count),
        Math.floor(bits / 2 ** 26) * 32,
        (bits % 2 ** 26) * 64,
      ]).float(-3, 5, options)
    const ulp = 2 ** -52
    // [1, 2) has 2^52 floats, so 2 values of the bits select each one
    expect([0, 1, 2, 3, 4, 2 ** 53 - 1].map((bits) => at(2 * 1074 + 1, bits))).toEqual([
      1,
      1,
      1 + ulp,
      1 + ulp,
      1 + 2 * ulp,
      2 - ulp,
    ])
    expect([0, 1, 2, 2 ** 53 - 1].map((bits) => at(2 * 1074 + 2, bits))).toEqual([
      -1,
      -1,
      -1 - ulp,
      -2 + ulp,
    ])
    // [-3, -2] has 2^51 + 1 floats, so 3 values of the bits select each one, up to `min`
    expect([0, 2, 3, 3 * 2 ** 51 + 2].map((bits) => at(2 * 1074 + 4, bits))).toEqual([
      -2,
      -2,
      -2 - 2 * ulp,
      -3,
    ])
  })

  test('bool() returns true with the given probability', () => {
    const random = createRandomSource(RUN_SEED)
    expect(countValues(1_000, () => random.bool(0))).toEqual(new Map([[false, 1_000]]))
    expect(countValues(1_000, () => random.bool(1))).toEqual(new Map([[true, 1_000]]))
    const trueCount = countValues(10_000, () => random.bool(0.25)).get(true)
    expect(trueCount).toBeGreaterThan(2_350)
    expect(trueCount).toBeLessThan(2_650)
    // each probability is exact: the next raw value decides while the bits are equal
    expect(replay([2 ** 32 - 1, 2 ** 32 - 1]).bool(2 ** -40)).toBe(true)
    expect(replay([2 ** 32 - 1, 2 ** 32 - 2 ** 24 - 1]).bool(2 ** -40)).toBe(false)
    expect(replay([2 ** 32 - 2]).bool(2 ** -40)).toBe(false)
    expect(replay(Array.from({ length: 34 }, () => 2 ** 32 - 1)).bool(Number.MIN_VALUE)).toBe(true)
    expect(replay(Array.from({ length: 33 }, () => 2 ** 32 - 1)).bool(Number.MIN_VALUE)).toBe(false)
    // 1 raw value decides the result of almost every call
    let reads = 0
    const counted = createRandomSource(RUN_SEED)
    const { uint32 } = counted
    counted.uint32 = () => {
      reads++
      return uint32()
    }
    for (let i = 0; i < 1000; i++) {
      counted.bool(0.3)
    }
    expect(reads).toBe(1000)
    expect(() => random.bool(1.5)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.bool() expects a probability between 0 and 1, received 1.5.]`,
    )
    expect(() => random.bool(Number.NaN)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.bool() expects a probability between 0 and 1, received NaN.]`,
    )
  })

  test('pick() returns an item of the array', () => {
    const random = createRandomSource(RUN_SEED)
    const nodes = ['node-1', 'node-2', 'node-3']
    const counts = countValues(3_000, () => random.pick(nodes))
    expect([...counts.keys()].sort()).toEqual(nodes)
    expect(() => random.pick([])).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.pick() cannot pick from an empty array.]`,
    )
  })

  test('weighted() uses the weights and never returns a value with weight 0', () => {
    const random = createRandomSource(RUN_SEED)
    const counts = countValues(10_000, () =>
      random.weighted([
        ['deliver', 8],
        ['drop', 0],
        ['delay', 2],
      ]),
    )
    expect(counts.has('drop')).toBe(false)
    expect(counts.get('deliver')).toBeGreaterThan(7_850)
    expect(counts.get('deliver')).toBeLessThan(8_150)
    expect(() => random.weighted([['drop', 0]])).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.weighted() needs at least one weight above 0.]`,
    )
    expect(() => random.weighted([['drop', -1]])).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.weighted() expects finite weights that are 0 or more, received -1.]`,
    )
    expect(() =>
      random.weighted([
        ['deliver', Number.MAX_VALUE],
        ['delay', Number.MAX_VALUE],
      ]),
    ).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.weighted() supports a sum of weights of at most Number.MAX_VALUE.]`,
    )
  })

  test('shuffle() returns a shuffled copy', () => {
    const random = createRandomSource(RUN_SEED)
    const messages = ['append', 'commit', 'heartbeat', 'vote', 'snapshot']
    const shuffled = random.shuffle(messages)
    expect(shuffled).toMatchInlineSnapshot(`
      [
        "vote",
        "heartbeat",
        "snapshot",
        "commit",
        "append",
      ]
    `)
    expect([...shuffled].sort()).toEqual([...messages].sort())
    expect(messages).toEqual(['append', 'commit', 'heartbeat', 'vote', 'snapshot'])
  })

  test('sample() returns different items of the array', () => {
    const random = createRandomSource(RUN_SEED)
    const nodes = ['node-1', 'node-2', 'node-3', 'node-4', 'node-5']
    const sample = random.sample(nodes, 3)
    expect(sample).toHaveLength(3)
    expect(new Set(sample).size).toBe(3)
    expect(random.sample(nodes, 0)).toEqual([])
    expect(() => random.sample(nodes, 6)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.sample() expects a count between 0 and 5, received 6.]`,
    )
  })

  test('bytes() returns the raw values in little endian order', () => {
    const value = createRandomSource(RUN_SEED).uint32()
    const bytes = createRandomSource(RUN_SEED).bytes(6)
    expect(bytes).toHaveLength(6)
    expect(Array.from(bytes.subarray(0, 4))).toEqual([
      value & 0xff,
      (value >>> 8) & 0xff,
      (value >>> 16) & 0xff,
      value >>> 24,
    ])
  })

  test('uuid() returns a version 4 UUID', () => {
    const uuid = createRandomSource(RUN_SEED).uuid()
    expect(uuid).toMatchInlineSnapshot(`"5d04c9de-759d-489a-a2d3-77ab0564e1c3"`)
    expect(uuid).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
  })

  test('fork() does not depend on the values that the parent returned before', () => {
    const parent = createRandomSource(RUN_SEED)
    const before = parent.fork('network')
    const other = createRandomSource(RUN_SEED)
    other.int(0, 100)
    other.uuid()
    const after = other.fork('network')
    expect(after.seed).toBe(before.seed)
    expect(after.uint32()).toBe(before.uint32())
    expect(parent.fork('faults').seed).not.toBe(before.seed)
  })

  test('fork() rejects a label that the random source already used', () => {
    const random = createRandomSource(RUN_SEED)
    random.fork('network')
    expect(() => random.fork('network')).toThrowErrorMatchingInlineSnapshot(
      `[Error: random.fork("network") was already called on the random source with the seed 0000000000000000. Use a different label for each fork.]`,
    )
  })

  test('getRandomStates() has the state of random and of each tracked fork that returned values', () => {
    const random = createRandomSource(RUN_SEED)
    trackRandomStates(random)
    const network = random.fork('network')
    random.fork('disk')
    const delay = network.fork('delay')
    delay.bool()
    expect([...getRandomStates(random).keys()]).toEqual(['[]', '["network","delay"]'])
    network.int(0, 10)
    expect([...getRandomStates(random).keys()]).toEqual([
      '[]',
      '["network"]',
      '["network","delay"]',
    ])
  })

  test('getRandomStates() is the same only after the same count of values', () => {
    function readValues(count: number) {
      const random = createRandomSource(RUN_SEED)
      trackRandomStates(random)
      const network = random.fork('network')
      for (let i = 0; i < count; i++) {
        network.uint32()
      }
      return getRandomStates(random)
    }
    expect(readValues(3)).toEqual(readValues(3))
    expect(readValues(3)).not.toEqual(readValues(4))
  })

  test('getRandomStates() of a source without tracking has only its own state', () => {
    const random = createRandomSource(RUN_SEED)
    random.fork('network').uint32()
    expect([...getRandomStates(random).keys()]).toEqual(['[]'])

    const released = createRandomSource(RUN_SEED)
    trackRandomStates(released)
    released.fork('network').uint32()
    trackRandomStates(released, false)
    released.fork('disk').uint32()
    expect([...getRandomStates(released).keys()]).toEqual(['[]'])
  })

  test('a source that tracks its forks keeps their states, but not the forks', async () => {
    const random = createRandomSource(RUN_SEED)
    trackRandomStates(random)
    // a simulation makes a fork for each message
    const forks = Array.from({ length: 100 }, (_, i) => {
      const fork = random.fork(`message:${i}`)
      fork.uint32()
      return new WeakRef(fork)
    })
    let alive = forks.length
    for (let attempt = 0; attempt < 10 && alive > 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      gc()
      alive = forks.filter((fork) => fork.deref()).length
    }
    expect(alive).toBe(0)
    expect(getRandomStates(random).size).toBe(101)
  })

  test('methods work without the object', () => {
    const { int, pick } = createRandomSource(RUN_SEED)
    const random = createRandomSource(RUN_SEED)
    expect(int(0, 100)).toBe(random.int(0, 100))
    expect(pick(['leader', 'follower'])).toBe(random.pick(['leader', 'follower']))
  })

  test('raw values of 0 give the simplest result', () => {
    expect(createRandomSource(FIRST_VALUE_ZERO).uint32()).toBe(0)

    const random = () => createRandomSource(FIRST_VALUE_ZERO)
    // the first raw value gives the high bits of a float
    expect(random().float()).toBeLessThan(2 ** -27)
    expect(random().int(5, 10)).toBe(5)
    expect(random().int(-5, 10)).toBe(0)
    expect(random().int(-10, -5)).toBe(-5)
    expect(random().bigint(-5n, 10n)).toBe(0n)
    expect(random().float(2, 3)).toBeLessThan(2 + 2 ** -27)
    expect(Math.abs(random().float(-2, 3))).toBeLessThan(2 ** -24)
    expect(random().bool(0.99)).toBe(false)
    expect(random().pick(['leader', 'follower'])).toBe('leader')
    expect(
      random().weighted([
        ['drop', 0],
        ['deliver', 1],
        ['delay', 9],
      ]),
    ).toBe('deliver')
    expect(random().sample(['leader', 'follower', 'candidate'], 1)).toEqual(['leader'])
    expect(random().shuffle(['leader', 'follower'])).toEqual(['leader', 'follower'])
    expect(Array.from(random().bytes(4))).toEqual([0, 0, 0, 0])
    expect(random().many('items', () => 'item')).toEqual([])
  })

  test('span() returns the result of the function', () => {
    const random = createRandomSource(RUN_SEED)
    const user = random.span('user', () => ({ id: random.uuid(), age: random.int(18, 99) }))
    const plain = createRandomSource(RUN_SEED)
    expect(user).toEqual({ id: plain.uuid(), age: plain.int(18, 99) })
  })

  test('span() and many() reject an async function', () => {
    const random = createRandomSource(RUN_SEED)
    expect(() => random.span('user', async () => random.uuid())).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.span("user") expects a function that is not async.]`,
    )
    expect(() =>
      random.many('users', async () => random.uuid(), { min: 1 }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.many("users") expects a function that is not async.]`,
    )
  })

  test('many() returns between min and max items with their index', () => {
    const random = createRandomSource(RUN_SEED)
    const lengths = new Set<number>()
    for (let i = 0; i < 1000; i++) {
      const items = random.many('items', (index) => index, { min: 2, max: 6 })
      expect(items).toEqual(Array.from({ length: items.length }, (_, index) => index))
      lengths.add(items.length)
    }
    expect([...lengths].sort()).toEqual([2, 3, 4, 5, 6])
  })

  test('many() returns the larger of min + 5 and 2 * min items on average', () => {
    const random = createRandomSource(RUN_SEED)
    const average = (options: { min?: number; max?: number }) => {
      let total = 0
      for (let i = 0; i < 20_000; i++) {
        total += random.many('items', () => 'item', options).length
      }
      return total / 20_000
    }
    expect(average({})).toBeCloseTo(5, 0)
    expect(average({ min: 1 })).toBeCloseTo(6, 0)
    expect(average({ min: 10 })).toBeCloseTo(20, 0)
    expect(average({ max: 20 })).toBeCloseTo(5, 0)
    // at most the middle of `min` and `max`
    expect(average({ max: 4 })).toBeCloseTo(2, 1)
    expect(average({ max: 1 })).toBeCloseTo(0.5, 1)
    expect(average({ min: 2, max: 6 })).toBeCloseTo(4, 1)
    expect(average({ min: 3, max: 3 })).toBe(3)
  })

  test('many() rejects invalid options', () => {
    const random = createRandomSource(RUN_SEED)
    expect(() =>
      random.many('items', () => 1, { min: 3, max: 2 }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.many("items") expects integers with 0 <= min <= max, received 3 and 2.]`,
    )
  })

  test('many() with `unique` returns only different items', () => {
    const random = createRandomSource(RUN_SEED)
    for (let i = 0; i < 1000; i++) {
      const ids = random.many('ids', () => random.int(0, 9), { unique: true })
      expect(new Set(ids).size).toBe(ids.length)
    }
    // a function returns the value that must be different
    const users = random.many(
      'users',
      (index) => ({
        id: index,
        team: random.pick(['red', 'green', 'blue']),
      }),
      { min: 2, unique: (user) => user.team },
    )
    expect(users.length).toBeGreaterThanOrEqual(2)
    expect(new Set(users.map((user) => user.team)).size).toBe(users.length)
    expect(users.map((user) => user.id)).toEqual(users.map((_, index) => index))
  })

  test('many() with `unique` reads 1 more item after a duplicate', () => {
    const more = 2 ** 32 - 1
    const one = Math.floor(2 ** 32 / 10)
    // 0, then 0 again, then 1, and then the value that ends the array
    const random = replay([more, 0, more, 0, more, one, 0])
    const indexes: number[] = []
    const ids = random.many(
      'ids',
      (index) => {
        indexes.push(index)
        return random.int(0, 9)
      },
      { unique: true },
    )
    expect(ids).toEqual([0, 1])
    expect(indexes).toEqual([0, 1, 1])
  })

  test('many() with `unique` stops after too many duplicates', () => {
    const random = createRandomSource(RUN_SEED)
    let calls = 0
    const ids = random.many(
      'ids',
      () => {
        calls++
        return 7
      },
      { unique: true },
    )
    expect(ids).toEqual([7])
    // 1 item and 4 duplicates
    expect(calls).toBe(5)
    expect(() =>
      random.many('ids', () => 7, { min: 2, unique: true }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: random.many("ids") needs 2 unique items, but 5 calls of the function returned only 1.]`,
    )
    expect(() =>
      // @ts-expect-error the option is a boolean or a function
      random.many('ids', () => 7, { unique: 'id' }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.many("ids") expects a boolean or a function as the "unique" option, received string.]`,
    )
  })

  test('string() returns characters of the alphabet', () => {
    const random = createRandomSource(RUN_SEED)
    expect(random.string(12)).toMatch(/^[ -~]{12}$/)
    expect(random.string(8, 'ab')).toMatch(/^[ab]{8}$/)
    expect(random.string(0)).toBe('')
    // a character with 2 code units stays whole
    expect(random.string(4, '😀🎉')).toMatch(/^(?:😀|🎉){4}$/u)
    // a string alphabet is split into code points, so a skin tone is a character of its own
    expect(new Set(random.string(200, '👍🏽'))).toEqual(new Set(['👍', '🏽']))
    // in an array, each item is one character
    expect(random.string(4, ['👍🏽', '🇺🇸', 'GET'])).toMatch(/^(?:👍🏽|🇺🇸|GET){4}$/u)
    expect(random.string(3, ['👍🏽'])).toHaveLength(12)
    const counts = countValues(30_000, () => random.string(1, 'abc'))
    expect([...counts.keys()].sort()).toEqual(['a', 'b', 'c'])
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(9_500)
      expect(count).toBeLessThan(10_500)
    }
    // the default alphabet has each printable ASCII character
    const characters = new Set(random.string(5_000))
    expect(characters.size).toBe(95)
    expect([...characters].sort().join('')).toMatch(/^ .*~$/)
  })

  test('string() with a range returns a string of random length', () => {
    const random = createRandomSource(RUN_SEED)
    const plain = createRandomSource(RUN_SEED)
    const lengths = new Set<number>()
    for (let i = 0; i < 1_000; i++) {
      const text = random.string({ min: 1, max: 4 }, 'abc')
      // the same values as `many` with `pick`
      const items = plain.many('text', () => plain.pick(['a', 'b', 'c']), { min: 1, max: 4 })
      expect(text).toBe(items.join(''))
      lengths.add(text.length)
    }
    expect([...lengths].sort()).toEqual([1, 2, 3, 4])
    // raw values of 0 give the shortest string of the first character
    expect(replay([]).string({ min: 2 }, 'abc')).toBe('aa')
    expect(replay([]).string(3, 'abc')).toBe('aaa')
    expect(replay([]).string(3)).toBe('   ')
    expect(replay([]).string(2, ['GET', 'POST'])).toBe('GETGET')
  })

  test('string() rejects invalid arguments', () => {
    const random = createRandomSource(RUN_SEED)
    expect(() => random.string(-1)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.string() expects a length of 0 or more, received -1.]`,
    )
    expect(() => random.string(1.5)).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.string() expects a length of 0 or more, received 1.5.]`,
    )
    // @ts-expect-error the length is required
    expect(() => random.string()).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.string() expects a length or an object with "min" or "max", received undefined.]`,
    )
    expect(() => random.string({ min: 3, max: 2 })).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.string() expects integers with 0 <= min <= max, received 3 and 2.]`,
    )
    expect(() => random.string(3, '')).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.string() cannot make a string from an empty alphabet.]`,
    )
    expect(() => random.string(3, [])).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.string() cannot make a string from an empty alphabet.]`,
    )
    expect(() => random.string(3, ['a', ''])).toThrowErrorMatchingInlineSnapshot(
      `[RangeError: random.string() expects characters of the alphabet that are not empty, received an empty string at index 1.]`,
    )
    // @ts-expect-error the items of the alphabet are strings
    expect(() => random.string(3, ['a', 1])).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.string() expects strings in the alphabet, received number at index 1.]`,
    )
    // @ts-expect-error the alphabet is a string or an array
    expect(() => random.string(3, 5)).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.string() expects a string or an array of strings as the alphabet, received number.]`,
    )
  })

  test('many() rejects arguments that are not the function and then the options', () => {
    const random = createRandomSource(RUN_SEED)
    expect(() =>
      // @ts-expect-error the function is the second argument
      random.many('items', { max: 2 }, () => 1),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.many("items") expects a function as the second argument, received object.]`,
    )
    // @ts-expect-error the function is missing
    expect(() => random.many('items')).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.many("items") expects a function as the second argument, received undefined.]`,
    )
    // @ts-expect-error the options are an object
    expect(() => random.many('items', () => 1, 3)).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.many("items") expects an object with the options, received number.]`,
    )
  })

  test('subset() returns items in their original order, and each count has the same chance', () => {
    const random = createRandomSource(RUN_SEED)
    const items = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    const counts = countValues(55_000, () => {
      const subset = random.subset(items)
      expect(subset.every((item, index) => index === 0 || item > subset[index - 1])).toBe(true)
      return subset.length
    })
    expect([...counts.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(4_700)
      expect(count).toBeLessThan(5_300)
    }
    expect(random.subset([])).toEqual([])
    // raw values of 0 select no item
    expect(replay([]).subset(items)).toEqual([])
    // 1 rate, and then 1 decision for each item
    const subset = createRandomSource(RUN_SEED).subset(items)
    const plain = createRandomSource(RUN_SEED)
    const rate = plain.float()
    expect(subset).toEqual(items.filter(() => plain.bool(rate)))
  })

  test('many() rejects a call without a label', () => {
    const random = createRandomSource(RUN_SEED)
    // @ts-expect-error the label is missing
    expect(() => random.many(() => 1)).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: random.many() expects a string label, received function.]`,
    )
  })
})

describe('draw', () => {
  // the generator of another library
  class Die {
    constructor(readonly sides: number) {}
  }

  addRandomAdapter({
    label: 'dice',
    test: (value): value is Die => value instanceof Die,
    generate: (die, random) => ({ value: random.int(1, die.sides) }),
  })

  test('returns the value of the adapter that accepts the source', () => {
    const random = createRandomSource(RUN_SEED)
    const plain = createRandomSource(RUN_SEED)
    expect(random.draw('roll', new Die(6))).toBe(plain.int(1, 6))
    expect(random.draw('roll', new Die(20))).toBe(plain.int(1, 20))
  })

  test('returns a source that no adapter accepts, and reads no numbers', () => {
    const random = createRandomSource(RUN_SEED)
    const options = { retries: 3 }
    expect(random.draw('retries', 5)).toBe(5)
    expect(random.draw('options', options)).toBe(options)
    expect(random.uint32()).toBe(createRandomSource(RUN_SEED).uint32())
  })

  test('the last registered adapter that accepts the source makes the value', () => {
    class Coin {}
    addRandomAdapter({
      label: 'coin',
      test: (value): value is Coin => value instanceof Coin,
      generate: () => ({ value: 'heads' }),
    })
    addRandomAdapter({
      label: 'fair coin',
      test: (value): value is Coin => value instanceof Coin,
      generate: (_, random) => ({ value: random.bool() ? 'heads' : 'tails' }),
    })
    const random = createRandomSource(RUN_SEED)
    const plain = createRandomSource(RUN_SEED)
    expect(random.draw('toss', new Coin())).toBe(plain.bool() ? 'heads' : 'tails')
    expect(random.draw('roll', new Die(6))).toBe(plain.int(1, 6))
  })

  test('rejects an adapter that returns a promise or no value', () => {
    class Delayed {}
    class Empty {}
    addRandomAdapter({
      label: 'delayed',
      test: (value): value is Delayed => value instanceof Delayed,
      // @ts-expect-error `generate` cannot be async
      generate: async () => ({ value: 1 }),
    })
    addRandomAdapter({
      label: 'empty',
      test: (value): value is Empty => value instanceof Empty,
      // @ts-expect-error `generate` returns an object with a value
      generate: () => undefined,
    })
    const random = createRandomSource(RUN_SEED)
    expect(() => random.draw('delay', new Delayed())).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The random adapter "delayed" returned a promise from generate() in random.draw("delay"). generate() cannot be async.]`,
    )
    expect(() => random.draw('nothing', new Empty())).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The random adapter "empty" returned undefined from generate() in random.draw("nothing"). Return an object with a "value" property.]`,
    )
  })

  test('addRandomAdapter() rejects an object that is not an adapter', () => {
    const adapter = {
      label: 'dice',
      test: (value: unknown): value is Die => value instanceof Die,
      generate: (die: Die, random: RandomSource) => ({ value: random.int(1, die.sides) }),
    }
    const invalid = [
      null,
      { ...adapter, label: undefined },
      { ...adapter, label: Die },
      { ...adapter, test: undefined },
      { ...adapter, generate: undefined },
      { ...adapter, shrink: [] },
    ]
    for (const value of invalid) {
      // @ts-expect-error the values are not adapters
      expect(() => addRandomAdapter(value)).toThrow(
        new TypeError(
          'vi.addRandomAdapter() expects an object with a string "label" and the functions "test", "generate" and optionally "shrink".',
        ),
      )
    }
  })

  test('an adapter replaces the adapter with the same label', () => {
    class Card {}
    let tests = 0
    // a setup file registers its adapter for each test file
    for (const suit of ['hearts', 'spades']) {
      addRandomAdapter({
        label: 'cards',
        test: (value): value is Card => {
          tests++
          return value instanceof Card
        },
        generate: (_, random) => ({ value: `${random.int(1, 10)} of ${suit}` }),
      })
    }
    const random = createRandomSource(RUN_SEED)
    expect(random.draw('card', new Card())).toBe(
      `${createRandomSource(RUN_SEED).int(1, 10)} of spades`,
    )
    tests = 0
    expect(random.draw('retries', 5)).toBe(5)
    expect(tests).toBe(1)
  })
})

test('a label must be a string', () => {
  const random = createRandomSource(RUN_SEED)
  // @ts-expect-error a number is not a label
  expect(() => random.fork(1)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.fork() expects a string label, received number.]`,
  )
  // @ts-expect-error an object is not a label
  expect(() => random.fork({ id: 7 })).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.fork() expects a string label, received object.]`,
  )
  // @ts-expect-error null is not a label
  expect(() => random.fork(null)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.fork() expects a string label, received null.]`,
  )
  // @ts-expect-error a number is not a label
  expect(() => random.span(5, () => 0)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.span() expects a string label, received number.]`,
  )
  // @ts-expect-error a boolean is not a label
  expect(() => random.many(true, () => 0)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.many() expects a string label, received boolean.]`,
  )
  // @ts-expect-error a value without a label
  expect(() => random.draw(5)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.draw() expects a string label, received number.]`,
  )
})

test('a label cannot start with `$`', () => {
  const random = createRandomSource(RUN_SEED)
  expect(() => random.span('$user', () => 0)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.span() expects a label that does not start with "$", received "$user".]`,
  )
  expect(() => random.many('$users', () => 0)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.many() expects a label that does not start with "$", received "$users".]`,
  )
  expect(() => random.fork('$network')).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.fork() expects a label that does not start with "$", received "$network".]`,
  )
  expect(() => random.draw('$retries', 5)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.draw() expects a label that does not start with "$", received "$retries".]`,
  )
})

test('a label cannot start with `vitest:`', () => {
  const random = createRandomSource(RUN_SEED)
  expect(() => random.span('vitest:item', () => 0)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.span() expects a label that does not start with "vitest:", received "vitest:item".]`,
  )
  expect(() => random.many('vitest:item', () => 0)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.many() expects a label that does not start with "vitest:", received "vitest:item".]`,
  )
  expect(() => random.fork('vitest:globals')).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.fork() expects a label that does not start with "vitest:", received "vitest:globals".]`,
  )
  expect(() => random.draw('vitest:item', 5)).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: random.draw() expects a label that does not start with "vitest:", received "vitest:item".]`,
  )
})

test('forkVitestRandom creates a fork with a `vitest:` label', () => {
  const random = createRandomSource(RUN_SEED)
  trackRandomStates(random)
  forkVitestRandom(random, 'vitest:globals').int(0, 9)
  expect([...getRandomStates(random).keys()]).toMatchInlineSnapshot(`
    [
      "[]",
      "["vitest:globals"]",
    ]
  `)
  expect(() => forkVitestRandom(random, 'vitest:globals')).toThrowErrorMatchingInlineSnapshot(
    `[Error: random.fork("vitest:globals") was already called on the random source with the seed 0000000000000000. Use a different label for each fork.]`,
  )
})
