import type { RandomSource } from '@vitest/utils/random-source'
import type { RandomTapeRecord } from '@vitest/utils/random-tape'
import type { ShrinkOptions } from '../../../packages/vitest/src/runtime/runner/shrink/index'
import { addRandomAdapter, createRandomSource, deriveSeed } from '@vitest/utils/random-source'
import { RandomTape } from '@vitest/utils/random-tape'
import { describe, expect, test } from 'vitest'
import {
  buildValues,
  remove,
  removeAndStop,
  setValue,
  zerosOutsideFixed,
} from '../../../packages/vitest/src/runtime/runner/shrink/candidate'
import {
  compareTapes,
  countValues,
  shrinkTape,
} from '../../../packages/vitest/src/runtime/runner/shrink/index'
import {
  getKey,
  getSums,
  replaceForks,
} from '../../../packages/vitest/src/runtime/runner/shrink/key'

// The generators of another library, as the arbitraries of fast-check: a generator makes a value
// with the random numbers of the library, from a seed, and the shrinker of the library gives its
// simpler candidates.
class SeededGenerator<T> {
  constructor(
    readonly generate: (library: RandomSource) => T,
    readonly shrink: (value: T) => Iterable<T>,
  ) {}
}

// a generator whose adapter keeps the seeds in a fork, so that a new draw does not move the other
// values of the test
class IsolatedGenerator<T> {
  constructor(readonly generator: SeededGenerator<T>) {}
}

// the generators of a library that read the random source of the test, without a shrinker
class PlainGenerator<T> {
  constructor(readonly generate: (random: RandomSource) => T) {}
}

declare module '@vitest/utils/random-source' {
  interface RandomDrawable<T> {
    shrinkTestSeededGenerator: SeededGenerator<T>
    shrinkTestIsolatedGenerator: IsolatedGenerator<T>
    shrinkTestPlainGenerator: PlainGenerator<T>
  }
}

addRandomAdapter({
  label: 'seeded generator',
  test: (value): value is SeededGenerator<unknown> => value instanceof SeededGenerator,
  generate: (generator, random) => {
    const value = generator.generate(
      createRandomSource(deriveSeed(['library', String(random.uint32())])),
    )
    return { value, context: value }
  },
  *shrink(generator, _value, value) {
    for (const candidate of generator.shrink(value)) {
      yield { value: candidate, context: candidate }
    }
  },
})

const seedForks = new WeakMap<RandomSource, RandomSource>()

addRandomAdapter({
  label: 'isolated generator',
  test: (value): value is IsolatedGenerator<unknown> => value instanceof IsolatedGenerator,
  generate: ({ generator }, random) => {
    let seeds = seedForks.get(random)
    if (!seeds) {
      seeds = random.fork('library')
      seedForks.set(random, seeds)
    }
    const value = generator.generate(
      createRandomSource(deriveSeed(['library', String(seeds.uint32())])),
    )
    return { value, context: value }
  },
  *shrink({ generator }, _value, value) {
    for (const candidate of generator.shrink(value)) {
      yield { value: candidate, context: candidate }
    }
  },
})

addRandomAdapter({
  label: 'plain generator',
  test: (value): value is PlainGenerator<unknown> => value instanceof PlainGenerator,
  generate: (generator, random) => ({ value: generator.generate(random) }),
})

// an array of integers; a candidate has one item less, or one item nearer to 0
function integerList(min: number, max: number) {
  return new SeededGenerator(
    (library) => Array.from({ length: library.int(0, 10) }, () => library.int(min, max)),
    function* (items) {
      for (let i = 0; i < items.length; i++) {
        yield items.toSpliced(i, 1)
      }
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        for (let distance = Math.abs(item); distance > 0; distance = Math.floor(distance / 2)) {
          yield items.with(i, item - Math.sign(item) * distance)
        }
      }
    },
  )
}

// a value without simpler values
const token = new SeededGenerator(
  (library) => library.uuid(),
  () => [],
)

// the same values as `random.many`
const plainList = new PlainGenerator((random) => random.many('items', () => random.int(0, 1000)))

// the first seed for which the check fails
function findFailingSeed<T>(generate: (random: RandomSource) => T, check: (value: T) => boolean) {
  for (let i = 0; i < 10_000; i++) {
    const seed = deriveSeed(['shrink', String(i)])
    if (!check(generate(createRandomSource(seed)))) {
      return seed
    }
  }
  throw new Error('No seed fails the check.')
}

// runs the check with the values of a tape, as a test attempt does. The initial value is the
// first one that fails `initialCheck`, or the value that `initialValues` give.
async function shrink<T>(
  generate: (random: RandomSource) => T,
  check: (value: T) => boolean,
  {
    initialCheck = check,
    initialValues,
    ...options
  }: Partial<ShrinkOptions> & {
    initialCheck?: (value: T) => boolean
    initialValues?: number[]
  } = {},
) {
  const seed = initialValues
    ? deriveSeed(['shrink', 'values'])
    : findFailingSeed(generate, initialCheck)
  const recording = new RandomTape(
    initialValues ? { streams: [{ path: [], values: initialValues }] } : {},
  )
  const initial = generate(recording.createSource(seed))
  const result = await shrinkTape(
    recording.getRecords(),
    async (streams) => {
      const tape = new RandomTape({ streams, maxExtraReads: 1000 })
      let same: boolean
      try {
        same = !check(generate(tape.createSource(seed)))
      } catch {
        same = false
      }
      return { same, records: tape.getRecords() }
    },
    { now: () => 0, deadline: 1, maxRuns: 10_000, ...options },
  )
  const tape = new RandomTape({ streams: result.records })
  return { initial, shrunk: generate(tape.createSource(seed)), result }
}

describe('shrinkTape', () => {
  test('finds the smallest value that fails', async () => {
    const { initial, shrunk } = await shrink(
      (random) => random.many('jobs', () => random.int(0, 1000)),
      (values) => values.every((value) => value <= 500),
      { initialCheck: (values) => values.length < 2 || values.every((value) => value <= 500) },
    )
    expect(initial.length).toBeGreaterThan(1)
    expect(shrunk).toEqual([501])
  })

  test('moves a BigInt toward 0', async () => {
    const { initial, shrunk } = await shrink(
      (random) => random.bigint(-(2n ** 100n), 2n ** 100n - 1n),
      (value) => value < 10n ** 28n,
    )
    expect(initial).toBeGreaterThanOrEqual(10n ** 28n)
    expect(shrunk).toMatchInlineSnapshot(`10000000032415500127025758209n`)
  })

  test('shrinks an edge case of `int` and `bigint` into the integers below the edge cases', async () => {
    const options = { edgeCases: true }
    const fromEdge = async <T>(
      generate: (random: RandomSource) => T,
      check: (value: T) => boolean,
      words = 1,
    ) => {
      // the top raw value gives the last edge case, `min` or `max`
      const initialValues = [2 ** 32 - 1, ...Array.from({ length: words - 1 }, () => 0)]
      const { initial, shrunk } = await shrink(generate, check, { initialValues })
      return [initial, shrunk]
    }
    expect(
      await fromEdge(
        (random) => random.int(0, 1000, options),
        (value) => value < 900,
      ),
    ).toEqual([1000, 900])
    expect(
      await fromEdge(
        (random) => random.int(-1000, 1000, options),
        (value) => Math.abs(value) < 900,
      ),
    ).toEqual([-1000, 900])
    // the edge case is the simplest value that fails
    expect(
      await fromEdge(
        (random) => random.int(0, 1000, options),
        (value) => value !== 1000,
      ),
    ).toEqual([1000, 1000])
    expect(
      await fromEdge(
        (random) => random.int(0, 2 ** 31, options),
        (value) => value < 2 ** 30,
      ),
    ).toEqual([2 ** 31, 2 ** 30])
    expect(
      await fromEdge(
        (random) => random.int(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, options),
        (value) => value < 2 ** 40,
        2,
      ),
    ).toMatchInlineSnapshot(`
      [
        -9007199254740991,
        1100560763017,
      ]
    `)
    expect(
      await fromEdge(
        (random) => random.bigint(-(2n ** 100n), 2n ** 100n, options),
        (value) => value < 10n ** 28n,
        4,
      ),
    ).toMatchInlineSnapshot(`
      [
        -1267650600228229401496703205376n,
        10000000229947523726746451046n,
      ]
    `)
  })

  test('removes any character of a string of random length', async () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 '
    const { initial, shrunk } = await shrink(
      (random) => random.string({ max: 20 }, alphabet),
      // the check fails if a space follows a digit
      (text) => !/\d /.test(text),
    )
    expect({ initial, shrunk }).toMatchInlineSnapshot(`
      {
        "initial": "3 1d4m",
        "shrunk": "0 ",
      }
    `)
  })

  test('removes and replaces whole items of an array alphabet', async () => {
    const { initial, shrunk } = await shrink(
      (random) => random.string({ max: 20 }, ['a', ' ', '\n', '\r\n']),
      // the check fails for a Windows line break
      (text) => !text.includes('\r\n'),
      { initialCheck: (text) => !text.includes('a\r\n') },
    )
    expect(initial).toContain('a\r\n')
    expect(shrunk).toBe('\r\n')
  })

  test('a string with a fixed length keeps its length', async () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 '
    const { initial, shrunk } = await shrink(
      (random) => random.string(8, alphabet),
      (text) => !/\d /.test(text),
    )
    expect({ initial, shrunk }).toMatchInlineSnapshot(`
      {
        "initial": "1x0 ef2m",
        "shrunk": "aa0 aaaa",
      }
    `)
  })

  test('removes any item of a subset', async () => {
    const nodes = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9']
    const { initial, shrunk } = await shrink(
      (random) => random.subset(nodes),
      // the check fails if n3 and n7 are both in the subset
      (down) => !(down.includes('n3') && down.includes('n7')),
    )
    expect({ initial, shrunk }).toMatchInlineSnapshot(`
      {
        "initial": [
          "n0",
          "n1",
          "n2",
          "n3",
          "n6",
          "n7",
          "n8",
        ],
        "shrunk": [
          "n3",
          "n7",
        ],
      }
    `)
  })

  test('removes the duplicates and the other items of a unique array', async () => {
    const { initial, shrunk } = await shrink(
      (random) => random.many('ids', () => random.int(0, 50), { unique: true }),
      // the check fails if 2 ids differ by 1
      (ids) => !ids.some((id) => ids.includes(id + 1)),
    )
    expect({ initial, shrunk }).toMatchInlineSnapshot(`
      {
        "initial": [
          35,
          33,
          29,
          45,
          30,
          38,
          22,
          27,
          5,
          12,
        ],
        "shrunk": [
          1,
          0,
        ],
      }
    `)
  })

  test('moves a byte that causes the failure to the start of its value', async () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    const { initial, shrunk } = await shrink(
      (random) => Array.from(random.bytes(6), (byte) => alphabet[byte % alphabet.length]).join(''),
      (code) => !/[IO]/.test(code),
    )
    expect({ initial, shrunk }).toMatchInlineSnapshot(`
      {
        "initial": "2IHQPM",
        "shrunk": "IAAAAA",
      }
    `)
  })

  test('removes the items that do not cause the failure', async () => {
    const { shrunk } = await shrink(
      (random) => random.many('jobs', () => random.int(0, 100)),
      // fails if a 7 comes before a value above 50
      (values) => !values.some((value, i) => value === 7 && values.slice(i).some((v) => v > 50)),
    )
    expect(shrunk).toEqual([7, 51])
  })

  test('removes the next parts at the same level with few runs', async () => {
    const sizes: number[] = []
    const { initial, shrunk } = await shrink(
      (random) => random.many('jobs', () => random.int(0, 100)),
      (values) => values.length < 3,
      {
        // 150 items: the largest raw value adds an item, and the next raw value is the item
        initialValues: Array.from({ length: 150 }, () => [0xffffffff, 0x80000000]).flat(),
        onProgress: ({ values }) => sizes.push(values),
      },
    )
    expect(initial.length).toBeGreaterThan(100)
    expect(shrunk).toEqual([0, 0, 0])
    // 3 items read at most 7 values; 1 run for each removed item would need more than 100 runs
    expect(sizes.findIndex((size) => size <= 7)).toBeLessThan(30)
  })

  test('replaces a part with a smaller part of the same kind', async () => {
    interface Tree {
      children: Tree[]
    }
    const generate = (random: RandomSource, depth = 0): Tree =>
      random.span('tree', () => ({
        children:
          depth < 4 ? random.many('children', () => generate(random, depth + 1), { max: 3 }) : [],
      }))
    const height = (tree: Tree): number => 1 + Math.max(0, ...tree.children.map(height))
    const { shrunk } = await shrink(generate, (tree) => height(tree) < 3)
    expect(shrunk).toEqual({ children: [{ children: [{ children: [] }] }] })
  })

  test('shrinks each fork without a change of the other forks', async () => {
    const { shrunk } = await shrink(
      (random) => {
        const network = random.fork('network')
        const faults = random.fork('faults')
        return {
          delays: network.many('delays', () => network.int(0, 100)),
          drops: faults.many('drops', () => faults.bool(0.3)),
        }
      },
      ({ delays, drops }) => !(delays.some((delay) => delay > 90) && drops.includes(true)),
    )
    expect(shrunk).toEqual({ delays: [91], drops: [true] })
  })

  test('removes an item of `many` with the values that it read from a fork', async () => {
    const { shrunk } = await shrink(
      (random) => {
        const keys = random.fork('keys')
        return random.many('ops', () => ({
          kind: random.pick(['put', 'del']),
          key: keys.int(0, 9),
        }))
      },
      (ops) => {
        // the cache never deletes the keys 5 to 9
        const cache = new Set<number>()
        const model = new Set<number>()
        for (const { kind, key } of ops) {
          if (kind === 'put') {
            cache.add(key)
            model.add(key)
          } else {
            if (key < 5) {
              cache.delete(key)
            }
            model.delete(key)
          }
        }
        return [...cache].sort().join() === [...model].sort().join()
      },
    )
    expect(shrunk).toMatchInlineSnapshot(`
      [
        {
          "key": 6,
          "kind": "put",
        },
        {
          "key": 6,
          "kind": "del",
        },
      ]
    `)
  })

  test('removes an item of a full `many` when the items read from a fork', async () => {
    const { initial, shrunk } = await shrink(
      (random) => {
        const sizes = random.fork('sizes')
        return random.many('jobs', () => sizes.int(0, 1000), { max: 10 })
      },
      (jobs) => jobs.every((job) => job <= 500),
      // only the last item fails, so a stop before it cannot make the array shorter
      {
        initialCheck: (jobs) =>
          jobs.length < 10 || jobs.slice(0, -1).some((job) => job > 500) || jobs[9] <= 500,
      },
    )
    expect(initial).toHaveLength(10)
    expect(shrunk).toEqual([501])
  })

  test('stops after the maximum count of runs', async () => {
    const { result } = await shrink(
      (random) => random.many('jobs', () => random.int(0, 1000)),
      (values) => values.every((value) => value <= 500),
      { maxRuns: 5 },
    )
    expect(result.runs).toBe(5)
  })

  test('makes each value smaller when no other change fails', async () => {
    // a cache of 32 keys fails only with 32 different keys, so a removed key or a key of 0 passes
    const { initial, shrunk } = await shrink(
      (random) => Array.from({ length: 42 }, () => random.int(0, 10_000)),
      (keys) => new Set(keys).size < 32,
    )
    expect(new Set(initial).size).toBeGreaterThan(32)
    expect(shrunk).toEqual([
      ...Array.from({ length: 11 }, () => 0),
      ...Array.from({ length: 31 }, (_, i) => i + 1),
    ])
  })

  test('does not keep an input that makes the test read more values', async () => {
    // a raw 0 gives 'add', so a tape of zeros fills the cart with 10 items
    const { initial, shrunk } = await shrink(
      (random) => {
        const cart: string[] = []
        for (let i = 0; i < 10; i++) {
          if (random.pick(['add', 'checkout']) === 'checkout') {
            break
          }
          cart.push(`item ${i}`)
        }
        return cart
      },
      (cart) => cart.length <= 3,
      { initialCheck: (cart) => cart.length !== 4 },
    )
    expect(initial).toHaveLength(4)
    expect(shrunk).toEqual(['item 0', 'item 1', 'item 2', 'item 3'])
  })

  test('stops after a loop of runs without a smaller input', async () => {
    const generate = (random: RandomSource) => Array.from({ length: 300 }, () => random.uint32())
    // only the values of the first seed fail
    const failing = generate(createRandomSource(deriveSeed(['shrink', '0']))).join()
    const { result } = await shrink(generate, (values) => values.join() !== failing)
    expect(result).toMatchObject({ shrunk: false, timedOut: false })
    expect(result.runs).toMatchInlineSnapshot(`884`)
  })

  test('reports a stop at the deadline and the progress of each run', async () => {
    const recording = new RandomTape()
    recording.createSource(deriveSeed(['shrink', '0'])).bytes(40)
    const progress: { runs: number; values: number }[] = []
    let time = 0
    const result = await shrinkTape(
      recording.getRecords(),
      async () => ({ same: false, records: [] }),
      {
        now: () => time++,
        deadline: 10,
        onProgress: (entry) => progress.push(entry),
      },
    )
    expect(result.timedOut).toBe(true)
    expect(progress.at(-1)).toEqual({ runs: result.runs, values: 10 })
    expect(countValues(result.records)).toBe(10)
  })

  test('skips an input that reads the same values as a run that was too slow', async () => {
    const generate = (random: RandomSource) => random.many('jobs', () => random.int(0, 1000))
    const seed = findFailingSeed(generate, (values) => values.every((value) => value <= 500))
    const recording = new RandomTape()
    generate(recording.createSource(seed))
    const slowReads: string[] = []
    const result = await shrinkTape(
      recording.getRecords(),
      async (streams) => {
        const tape = new RandomTape({ streams, maxExtraReads: 1000 })
        const values = generate(tape.createSource(seed))
        const records = tape.getRecords()
        // a test that waits for the first value, so it never ends without values
        if (!values.length) {
          slowReads.push(JSON.stringify(records.map(({ values, length }) => [values, length])))
          return { same: false, slow: true, records }
        }
        return { same: values.some((value) => value > 500), records }
      },
      { now: () => 0, deadline: 1 },
    )
    const shrunk = generate(new RandomTape({ streams: result.records }).createSource(seed))
    expect(shrunk).toEqual([501])
    expect(slowReads.length).toBeGreaterThan(0)
    expect(new Set(slowReads).size).toBe(slowReads.length)
  })

  test('shrinks a drawn value with the shrinker of its adapter', async () => {
    const { initial, shrunk, result } = await shrink(
      (random) => random.draw('amounts', integerList(-100, 100)),
      (amounts) => amounts.every((amount) => amount >= -3),
      { initialCheck: (amounts) => amounts.length < 3 || amounts.every((amount) => amount >= -3) },
    )
    expect(initial.length).toBeGreaterThan(2)
    expect(shrunk).toEqual([-4])
    expect(result.records[0].steps?.[0].length).toBeGreaterThan(0)
  })

  test('only the final replay repeats the accepted steps of a draw', async () => {
    let generations = 0
    let shrinks = 0
    const source = new SeededGenerator<number>(
      () => {
        generations++
        return 100
      },
      (value) => {
        shrinks++
        return value ? [0, value - 1] : []
      },
    )
    const { shrunk, result } = await shrink(
      (random) => random.draw('count', source),
      (value) => value < 5,
      { initialValues: [42] },
    )
    expect(shrunk).toBe(5)
    expect(generations).toBe(2)
    // One shrink per attempt, then all 95 steps from the seed.
    expect(shrinks).toBe(result.runs + 95)
  })

  test('resumes a draw with the generator selected by the last accepted run', async () => {
    const { shrunk } = await shrink(
      (random) => {
        const flag = random.bool()
        const source = new SeededGenerator<number>(
          () => (flag ? 1 : 5),
          (value) => (value ? [value - 1] : []),
        )
        return { flag, count: random.fork('target').draw('count', source) }
      },
      () => false,
      { initialCheck: ({ flag }) => !flag },
    )
    expect(shrunk).toEqual({ flag: false, count: 0 })
  })

  test('does not change the numbers of a draw whose adapter has a shrinker', async () => {
    // the check fails for each input, so the search sets each other number to 0
    const { initial, shrunk } = await shrink(
      (random) => ({ token: random.draw('token', token), retries: random.int(0, 10) }),
      () => false,
      { initialCheck: ({ retries }) => retries === 0 },
    )
    expect(shrunk).toEqual({ token: initial.token, retries: 0 })
  })

  test('does not change the numbers that a draw with a shrinker read from another fork', async () => {
    const { initial, shrunk } = await shrink(
      (random) => ({
        token: random.draw('token', new IsolatedGenerator(token)),
        retries: random.int(0, 10),
      }),
      () => false,
      { initialCheck: ({ retries }) => retries === 0 },
    )
    expect(shrunk).toEqual({ token: initial.token, retries: 0 })
  })

  test('removes an item of `many` with the seed that its draw read from another fork', async () => {
    const { initial, shrunk } = await shrink(
      (random) =>
        random.many('requests', () => ({
          size: random.int(0, 4096),
          delays: random.draw('delays', new IsolatedGenerator(integerList(0, 1000))),
        })),
      (requests) => requests.every(({ delays }) => delays.every((delay) => delay <= 500)),
      {
        initialCheck: (requests) =>
          requests.length < 3 ||
          requests.every(({ delays }) => delays.every((delay) => delay <= 500)),
      },
    )
    expect(initial.length).toBeGreaterThan(2)
    expect(shrunk).toEqual([{ size: 0, delays: [501] }])
  })

  test('shrinks the values of draws and the other numbers in the same search', async () => {
    const { shrunk } = await shrink(
      (random) => ({
        amounts: random.draw('amounts', integerList(-100, 100)),
        retries: random.int(0, 10),
      }),
      ({ amounts, retries }) => retries < 6 || amounts.every((amount) => amount >= -3),
    )
    expect(shrunk).toEqual({ amounts: [-4], retries: 6 })
  })

  test('removes the items of many that have a draw, and shrinks the draws of the other items', async () => {
    const { initial, shrunk } = await shrink(
      (random) => random.many('orders', () => random.draw('amounts', integerList(-100, 100))),
      (orders) => orders.every((amounts) => amounts.every((amount) => amount >= -3)),
      {
        initialCheck: (orders) =>
          orders.length < 3 || orders.flat().every((amount) => amount >= -3),
      },
    )
    expect(initial.length).toBeGreaterThan(2)
    expect(shrunk).toEqual([[-4]])
  })

  test('a draw without a shrinker gets simpler values from the numbers that it reads', async () => {
    const { shrunk } = await shrink(
      (random) => random.draw('jobs', plainList),
      (jobs) => jobs.every((job) => job <= 500),
    )
    expect(shrunk).toEqual([501])
  })

  test('shrinks a draw of a fork', async () => {
    const { shrunk } = await shrink(
      (random) => ({
        delays: random.fork('network').draw('delays', integerList(0, 1000)),
        retries: random.int(0, 10),
      }),
      ({ delays, retries }) => retries < 3 || delays.every((delay) => delay <= 500),
    )
    expect(shrunk).toEqual({ delays: [501], retries: 3 })
  })

  test('removes an item of `many` with the draw that it made in a fork', async () => {
    const { initial, shrunk } = await shrink(
      (random) => {
        const network = random.fork('network')
        return random.many('requests', () => ({
          size: random.int(0, 4096),
          delays: network.draw('delays', integerList(0, 1000)),
        }))
      },
      (requests) => requests.every(({ delays }) => delays.every((delay) => delay <= 500)),
      {
        initialCheck: (requests) =>
          requests.length < 3 ||
          requests.every(({ delays }) => delays.every((delay) => delay <= 500)),
      },
    )
    expect(initial.length).toBeGreaterThan(2)
    expect(shrunk).toEqual([{ size: 0, delays: [501] }])
  })

  test('replaces a part with a part inside it, and keeps the steps of the draws of that part', async () => {
    interface Team {
      refunds: number[]
      teams: Team[]
    }
    const generate = (random: RandomSource, depth = 0): Team =>
      random.span('team', () => ({
        refunds: random.draw('refunds', integerList(-100, 100)),
        teams: depth < 3 ? random.many('teams', () => generate(random, depth + 1), { max: 2 }) : [],
      }))
    const isPaid = (team: Team): boolean =>
      team.refunds.every((refund) => refund >= -3) && team.teams.every(isPaid)
    const { initial, shrunk } = await shrink(generate, isPaid, {
      // only a team inside the first team fails
      initialCheck: (team) => team.refunds.some((refund) => refund < -3) || isPaid(team),
    })
    expect(initial.teams.length).toBeGreaterThan(0)
    expect(shrunk).toEqual({ refunds: [-4], teams: [] })
  })

  test('tries the other candidates of a draw after a run that was too slow', async () => {
    const generate = (random: RandomSource) => random.draw('amounts', integerList(-100, 100))
    const seed = findFailingSeed(generate, (amounts) => amounts.every((amount) => amount >= -3))
    const recording = new RandomTape()
    generate(recording.createSource(seed))
    let slowRuns = 0
    const result = await shrinkTape(
      recording.getRecords(),
      async (streams) => {
        const tape = new RandomTape({ streams, maxExtraReads: 1000 })
        const amounts = generate(tape.createSource(seed))
        const records = tape.getRecords()
        // a test that waits for the first amount, so it never ends without amounts
        if (!amounts.length) {
          slowRuns++
          return { same: false, slow: true, records }
        }
        return { same: amounts.some((amount) => amount < -3), records }
      },
      { now: () => 0, deadline: 1 },
    )
    const shrunk = generate(new RandomTape({ streams: result.records }).createSource(seed))
    // each candidate of the draw has the same numbers as the slow run, and other steps
    expect(slowRuns).toBeGreaterThan(0)
    expect(shrunk).toEqual([-4])
  })

  test('ends the candidates of a draw when a slow run did not read the draw', async () => {
    const generate = (random: RandomSource) => ({
      retries: random.int(0, 10),
      delays: random.fork('network').draw('delays', integerList(0, 1000)),
    })
    const check = ({ delays, retries }: ReturnType<typeof generate>) =>
      retries < 3 || delays.every((delay) => delay <= 500)
    const seed = findFailingSeed(generate, check)
    const recording = new RandomTape()
    generate(recording.createSource(seed))
    let slowRuns = 0
    const result = await shrinkTape(
      recording.getRecords(),
      async (streams) => {
        const tape = new RandomTape({ streams, maxExtraReads: 1000 })
        const random = tape.createSource(seed)
        // the machine was busy, so the first run with a step was stopped before it read the fork
        if (!slowRuns && streams.some(({ steps }) => steps?.some((draw) => draw.length))) {
          slowRuns++
          random.int(0, 10)
          return { same: false, slow: true, records: tape.getRecords() }
        }
        return { same: !check(generate(random)), records: tape.getRecords() }
      },
      { now: () => 0, deadline: 1 },
    )
    expect(slowRuns).toBe(1)
    const shrunk = generate(new RandomTape({ streams: result.records }).createSource(seed))
    expect(shrunk).toEqual({ delays: [501], retries: 3 })
  })

  test('keeps the initial input if no smaller input fails', async () => {
    // only the raw value of the first seed fails
    const failing = createRandomSource(deriveSeed(['shrink', '0'])).uint32()
    const { result } = await shrink(
      (random) => random.uint32(),
      (value) => value !== failing,
    )
    expect(result.shrunk).toBe(false)
    expect(result.records).toEqual([
      {
        path: [],
        values: [expect.any(Number)],
        length: 1,
        spans: expect.any(Array),
        draws: [],
        fixed: [],
      },
    ])
  })
})

describe('compareTapes', () => {
  const tape = (...streams: [string[], number[]][]): RandomTapeRecord[] =>
    streams.map(([path, values]) => ({
      path,
      values,
      length: values.length,
      spans: [],
      draws: [],
      fixed: [],
    }))

  test('a tape with fewer values is smaller', () => {
    expect(compareTapes(tape([[], [9]]), tape([[], [1, 1]]))).toBeLessThan(0)
    expect(
      compareTapes(tape([['network'], [9]]), tape([[], [1]], [['network'], [1]])),
    ).toBeLessThan(0)
  })

  test('a tape with the same count of values is smaller with smaller values', () => {
    expect(compareTapes(tape([[], [1, 2]]), tape([[], [1, 3]]))).toBeLessThan(0)
    expect(compareTapes(tape([[], [1, 2]]), tape([[], [1, 2]]))).toBe(0)
  })
})

describe('getKey', () => {
  // the record of 40 to 60 jobs, each with the value that continues the array and its own value
  const recordJobs = (): RandomTapeRecord => {
    const tape = new RandomTape()
    const random = tape.createSource(deriveSeed(['shrink', 'key']))
    random.many('jobs', () => random.int(0, 1000), { min: 40, max: 60 })
    const [record] = tape.getRecords()
    return record
  }
  const keyOf = (record: RandomTapeRecord) => getKey([record], getSums([record]), [])

  test('the key of a change is the key of the input that the change gives', () => {
    const record = recordJobs()
    const end = record.values.length
    const changes = [
      remove(record, 0, 2),
      remove(record, 30, 38),
      remove(record, end - 4, end),
      removeAndStop(record, 10, 14, 20),
      setValue(record, 0, 7),
      setValue(record, 41, 0),
      setValue(record, end - 1, 3),
      zerosOutsideFixed(record, 0, end),
      zerosOutsideFixed(record, 16, 24),
    ]
    for (const segments of changes) {
      const key = getKey([record], getSums([record]), [{ path: record.path, record, segments }])
      expect(key).toBe(keyOf({ ...record, values: buildValues(record, segments) }))
    }
    const keys = changes.map((segments) =>
      keyOf({ ...record, values: buildValues(record, segments) }),
    )
    expect(new Set(keys).size).toBe(changes.length)
  })

  test('an input with some other values has the sums of a new input with these values', () => {
    const record = recordJobs()
    const withValue = (index: number): RandomTapeRecord => ({
      ...record,
      values: record.values.with(index, record.values[index] + 1),
    })
    const end = record.values.length
    // another value at the start, in the middle and at the end, and another count of values
    const inputs = [
      withValue(0),
      withValue(41),
      withValue(end - 1),
      { ...record, values: record.values.slice(0, 50) },
    ]
    const sums = getSums([record])
    for (const next of inputs) {
      expect(replaceForks(sums, [{ previous: record, next }])).toEqual(getSums([{ ...next }]))
    }
  })
})
