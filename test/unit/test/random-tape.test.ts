import type { RandomSource } from '@vitest/utils/random-source'
import type { RandomCall } from '@vitest/utils/random-tape'
import {
  addRandomAdapter,
  createRandomSource,
  getRandomStates,
  trackRandomStates,
} from '@vitest/utils/random-source'
import {
  appendDrawStep,
  decodeRandomTape,
  encodeRandomTape,
  RandomTape,
  recordRandomCall,
} from '@vitest/utils/random-tape'
import { describe, expect, test } from 'vitest'

const RUN_SEED = '0000000000000000'

// The generators of another library, as the arbitraries of fast-check: a generator makes a value,
// and the shrinker of the library gives its simpler candidates.
class Generator<T> {
  constructor(
    readonly generate: (random: RandomSource) => T,
    readonly shrink: (value: T) => Iterable<T>,
  ) {}
}

// the generators of a library without a shrinker
class PlainGenerator<T> {
  constructor(readonly generate: (random: RandomSource) => T) {}
}

declare module '@vitest/utils/random-source' {
  interface RandomDrawable<T> {
    tapeTestGenerator: Generator<T>
    tapeTestPlainGenerator: PlainGenerator<T>
  }
}

addRandomAdapter({
  label: 'generator',
  test: (value): value is Generator<unknown> => value instanceof Generator,
  generate: (generator, random) => {
    const value = generator.generate(random)
    return { value, context: value }
  },
  *shrink(generator, _value, value) {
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

// an integer from 0 to `max`; the candidates of a value are 0, and then the values that are nearer
// to it, as in fast-check
function natural(max: number) {
  return new Generator(
    (random) => random.int(0, max),
    function* (value) {
      for (let distance = value; distance > 0; distance = Math.floor(distance / 2)) {
        yield value - distance
      }
    },
  )
}

describe('RandomTape', () => {
  test('a recording source returns the values of the seed', () => {
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    const plain = createRandomSource(RUN_SEED)
    const values = (source: typeof random) => [
      source.uuid(),
      source.int(0, 9),
      source.float(0, 1),
      source.fork('network').uint32(),
    ]
    expect(values(random)).toEqual(values(plain))
    expect(tape.getRecords().map(({ path, values }) => [path, values.length])).toEqual([
      [['network'], 1],
      [[], 7],
    ])
  })

  test('a replaying source reads the tape and then zeros', () => {
    const tape = new RandomTape({
      streams: [
        { path: [], values: [2 ** 31, 2 ** 31] },
        { path: ['network'], values: [2 ** 32 - 1] },
      ],
    })
    const random = tape.createSource(RUN_SEED)
    expect(random.bool()).toBe(true)
    expect(random.int(5, 10)).toBe(8)
    expect(random.int(5, 10)).toBe(5)
    expect(random.fork('network').pick(['leader', 'follower'])).toBe('follower')
    expect(random.fork('faults').pick(['leader', 'follower'])).toBe('leader')
  })

  test('the records keep the values that were read, and count the zeros at the end', () => {
    const tape = new RandomTape({ streams: [{ path: [], values: [7, 0, 9, 0, 0, 4] }] })
    const random = tape.createSource(RUN_SEED)
    random.uint32()
    random.uint32()
    random.uint32()
    random.uint32()
    random.fork('network').uint32()
    // a fork that read only zeros has a record, so that a replay gives it zeros again
    expect(tape.getRecords()).toEqual([
      { path: ['network'], values: [], length: 1, spans: expect.any(Array), draws: [], fixed: [] },
      { path: [], values: [7, 0, 9], length: 4, spans: expect.any(Array), draws: [], fixed: [] },
    ])
  })

  test('a replay reads the values of the seed after the length of the tape', () => {
    const tape = new RandomTape({
      streams: [{ path: [], values: [7], length: 3 }],
      afterEnd: 'seed',
    })
    const random = tape.createSource(RUN_SEED)
    const plain = createRandomSource(RUN_SEED)
    const seedValues = Array.from({ length: 5 }, () => plain.uint32())
    expect(Array.from({ length: 5 }, () => random.uint32())).toEqual([
      7,
      0,
      0,
      seedValues[3],
      seedValues[4],
    ])
    // a fork that is not on the tape reads the values of its own seed
    expect(random.fork('network').uint32()).toBe(plain.fork('network').uint32())
    const root = tape.getRecords().find((record) => record.path.length === 0)
    expect(root?.values).toEqual([7, 0, 0, seedValues[3], seedValues[4]])
  })

  test('each character of a string of random length is 1 part', () => {
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    random.string(3, 'ab')
    random.string({ min: 2, max: 2 }, 'ab')
    expect(tape.getRecords()[0].spans.map(({ label, start, end }) => `${label} ${start}-${end}`))
      .toMatchInlineSnapshot(`
        [
          "vitest:string 0-3",
          "vitest:item 3-5",
          "vitest:item 5-7",
          "vitest:string 3-7",
        ]
      `)
  })

  test('a subset is 1 part', () => {
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    random.subset(['leader', 'follower', 'candidate'])
    expect(
      tape.getRecords()[0].spans.map(({ label, start, end }) => `${label} ${start}-${end}`),
    ).toEqual(['vitest:subset 0-5'])
  })

  test('a duplicate item of a unique array is 1 part', () => {
    // each item reads 1 value for the length and 1 value for `int`: 0, then 0 again, then 1
    const tape = new RandomTape({ streams: [{ path: [], values: [0, 0, 0, 0, 0, 2 ** 31] }] })
    const random = tape.createSource(RUN_SEED)
    const ids = random.many('ids', () => random.int(0, 1), { min: 2, max: 2, unique: true })
    expect(ids).toEqual([0, 1])
    expect(tape.getRecords()[0].spans.map(({ label, start, end }) => `${label} ${start}-${end}`))
      .toMatchInlineSnapshot(`
        [
          "vitest:int 1-2",
          "vitest:item 0-2",
          "vitest:int 3-4",
          "vitest:item 2-4",
          "vitest:int 5-6",
          "vitest:item 4-6",
          "ids 0-6",
        ]
      `)
  })

  test('each call and each span is 1 part', () => {
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    random.span('user', () => [random.pick(['leader', 'follower']), random.float(0, 1)])
    random.many('ids', () => random.uuid(), { min: 1, max: 1 })
    expect(tape.getRecords()[0].spans).toMatchInlineSnapshot(`
      [
        {
          "depth": 1,
          "end": 1,
          "label": "vitest:pick",
          "start": 0,
        },
        {
          "depth": 1,
          "end": 3,
          "label": "vitest:float",
          "start": 1,
        },
        {
          "depth": 0,
          "end": 3,
          "label": "user",
          "start": 0,
        },
        {
          "depth": 2,
          "end": 8,
          "label": "vitest:uuid",
          "start": 4,
        },
        {
          "depth": 1,
          "end": 8,
          "label": "vitest:item",
          "start": 3,
        },
        {
          "depth": 0,
          "end": 8,
          "label": "ids",
          "start": 3,
        },
      ]
    `)
  })

  test('a draw is 1 part, and the report shows its value instead of the calls inside it', () => {
    const calls: RandomCall[] = []
    const tape = new RandomTape({ onCall: (call) => calls.push(call) })
    const random = tape.createSource(RUN_SEED)
    const delay = random.draw('delay', natural(1000))
    const retries = random.draw('retries', 5)
    expect(delay).toBe(createRandomSource(RUN_SEED).int(0, 1000))
    expect(retries).toBe(5)
    expect(tape.getRecords()).toEqual([
      {
        path: [],
        values: [createRandomSource(RUN_SEED).uint32()],
        length: 1,
        spans: [
          { label: 'vitest:int', start: 0, end: 1, depth: 1 },
          { label: 'delay', start: 0, end: 1, depth: 0 },
        ],
        draws: [{ start: 0, end: 1 }],
        fixed: [{ start: 0, end: 1 }],
        steps: [[]],
      },
    ])
    expect(
      calls.map(({ method, args, result, simplest }) => ({ method, args, result, simplest })),
    ).toEqual([
      { method: 'draw', args: ['delay'], result: delay, simplest: false },
      { method: 'draw', args: ['retries'], result: 5, simplest: true },
    ])
  })

  test('resuming a draw preserves its spans and the next random value', () => {
    const pair = new Generator(
      (random) => [random.int(0, 99), random.uint32()],
      () => [[0, 0]],
    )
    const run = (steps: number[]) => {
      // int rejects the first value, so this draw takes three reads.
      const tape = new RandomTape({
        streams: [{ path: [], values: [0xffffffff, 0x40000000, 200, 300], steps: [steps] }],
      })
      const random = tape.createSource(RUN_SEED)
      const value = random.draw('pair', pair)
      const next = random.uint32()
      return { value, next, records: tape.getRecords() }
    }
    const initial = run([])
    expect(initial.value).toEqual([25, 200])
    const resumed = run(appendDrawStep(initial.records[0].steps![0], 0))
    expect(resumed.value).toEqual([0, 0])
    expect(resumed.next).toBe(300)
    expect(resumed).toEqual(run([0]))
  })

  test('shrinking a draw advances an existing fork that generate reads', () => {
    const run = (tape: RandomTape) => {
      const random = tape.createSource(RUN_SEED)
      const seeds = random.fork('seeds')
      const source = new Generator(
        () => seeds.uint32(),
        () => [0],
      )
      const amount = random.draw('amount', source)
      return { amount, next: seeds.uint32() }
    }
    const recording = new RandomTape()
    const { next } = run(recording)
    const [fork, root] = recording.getRecords()
    const steps = [appendDrawStep(root.steps![0], 0)]
    const candidate = new RandomTape({ streams: [fork, { ...root, steps }] })
    expect(run(candidate)).toEqual({ amount: 0, next })
    expect(candidate.getRecords()).toEqual([fork, { ...root, steps }])
  })

  test('shrinking a draw reserves the label of a fork that generate creates but never reads', () => {
    const source = new Generator(
      (random) => {
        random.fork('network')
        return random.uint32()
      },
      () => [0],
    )
    const recording = new RandomTape()
    recording.createSource(RUN_SEED).draw('amount', source)
    const [record] = recording.getRecords()
    const steps = [appendDrawStep(record.steps![0], 0)]
    const candidate = new RandomTape({ streams: [{ ...record, steps }] })
    const random = candidate.createSource(RUN_SEED)
    expect(random.draw('amount', source)).toBe(0)
    expect(() => random.fork('network')).toThrowErrorMatchingInlineSnapshot(
      `[Error: random.fork("network") was already called on the random source with the seed 0000000000000000. Use a different label for each fork.]`,
    )
  })

  test('a replay applies the steps of a draw until a step has no candidate', () => {
    const recording = new RandomTape()
    const delay = recording.createSource(RUN_SEED).draw('delay', natural(1000))
    const [record] = recording.getRecords()
    const replay = (steps: number[][]) => {
      const calls: RandomCall[] = []
      const tape = new RandomTape({
        streams: [{ ...record, steps }],
        onCall: (call) => calls.push(call),
      })
      const value = tape.createSource(RUN_SEED).draw('delay', natural(1000))
      return { value, steps: tape.getRecords()[0].steps, simplest: calls[0].simplest }
    }
    expect(replay([])).toEqual({ value: delay, steps: [[]], simplest: false })
    expect(replay([[1]])).toEqual({
      value: delay - Math.floor(delay / 2),
      steps: [[1]],
      simplest: false,
    })
    // 0 has no candidates
    expect(replay([[0, 0, 3]])).toEqual({ value: 0, steps: [[0]], simplest: false })
  })

  test('each fork has the steps of its draws with a shrinker, in the order of these draws', () => {
    const recording = new RandomTape()
    const draw = (random: RandomSource) => [
      random.draw('plain', new PlainGenerator((source) => source.int(0, 1000))),
      random.draw('first', natural(1000)),
      random.draw('second', natural(1000)),
      random.fork('network').draw('delay', natural(1000)),
    ]
    const initial = draw(recording.createSource(RUN_SEED))
    const records = recording.getRecords()
    expect(records.map(({ path, draws, steps }) => ({ path, draws, steps }))).toEqual([
      { path: ['network'], draws: [{ start: 0, end: 1 }], steps: [[]] },
      {
        path: [],
        draws: [
          { start: 1, end: 2 },
          { start: 2, end: 3 },
        ],
        steps: [[], []],
      },
    ])
    const replay = new RandomTape({
      streams: records.map((record) => ({
        ...record,
        steps: record.path.length ? [[0]] : [[], [0]],
      })),
    })
    expect(draw(replay.createSource(RUN_SEED))).toEqual([initial[0], initial[1], 0, 0])
  })

  test('a draw inside `generate` has its own steps, after the steps of the outer draw', () => {
    const pair = new Generator(
      (random) => [random.draw('first', natural(1000)), random.draw('second', natural(1000))],
      function* ([first, second]) {
        yield [second, first]
      },
    )
    const recording = new RandomTape()
    const [first, second] = recording.createSource(RUN_SEED).draw('pair', pair)
    const [record] = recording.getRecords()
    expect(record.draws).toEqual([
      { start: 0, end: 2 },
      { start: 0, end: 1 },
      { start: 1, end: 2 },
    ])
    const steps = [appendDrawStep(record.steps![0], 0), [], []]
    const candidate = new RandomTape({ streams: [{ ...record, steps }] })
    expect(candidate.createSource(RUN_SEED).draw('pair', pair)).toEqual([second, first])
    expect(candidate.getRecords()[0].steps).toEqual(steps)
    const replay = new RandomTape({ streams: [{ ...record, steps: [[0], [], [0]] }] })
    expect(replay.createSource(RUN_SEED).draw('pair', pair)).toEqual([0, first])
    expect(replay.getRecords()[0].steps).toEqual([[0], [], [0]])
    expect(second).not.toBe(0)
  })

  test('a replay rejects a shrinker that is async, or that returns a candidate without a value', () => {
    class Delay {
      constructor(readonly shrink: (value: number) => unknown) {}
    }
    addRandomAdapter({
      label: 'delay',
      test: (value): value is Delay => value instanceof Delay,
      generate: (_, random) => ({ value: random.int(0, 1000) }),
      // @ts-expect-error the shrinkers of the test return results that are not valid
      shrink: (delay, value: number) => delay.shrink(value),
    })
    const replay = (shrink: (value: number) => unknown) => () => {
      const tape = new RandomTape({ streams: [{ path: [], values: [7], steps: [[0]] }] })
      return tape.createSource(RUN_SEED).draw('delay', new Delay(shrink))
    }
    expect(replay(async (value) => [{ value: value - 1 }])).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The random adapter "delay" returned a promise from shrink() in random.draw("delay"). shrink() cannot be async.]`,
    )
    expect(
      replay(async function* (value) {
        yield { value: value - 1 }
      }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The random adapter "delay" returned an async iterable from shrink() in random.draw("delay"). shrink() cannot be async.]`,
    )
    expect(replay((value) => [value - 1])).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The random adapter "delay" returned number from shrink() in random.draw("delay"). Return an object with a "value" property.]`,
    )
  })

  test('a span links the values that it read from other forks', () => {
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    const keys = random.fork('keys')
    random.many('ops', () => ({ kind: random.pick(['put', 'del']), key: keys.int(0, 9) }), {
      min: 2,
      max: 2,
    })
    // a span that reads only from a fork is a part too
    random.span('owner', () => keys.int(0, 9))
    const root = tape.getRecords().find((record) => record.path.length === 0)
    expect(root?.spans.filter((span) => span.links)).toMatchInlineSnapshot(`
      [
        {
          "depth": 1,
          "end": 2,
          "label": "vitest:item",
          "links": [
            {
              "end": 1,
              "path": [
                "keys",
              ],
              "start": 0,
            },
          ],
          "start": 0,
        },
        {
          "depth": 1,
          "end": 4,
          "label": "vitest:item",
          "links": [
            {
              "end": 2,
              "path": [
                "keys",
              ],
              "start": 1,
            },
          ],
          "start": 2,
        },
        {
          "depth": 0,
          "end": 4,
          "label": "ops",
          "links": [
            {
              "end": 2,
              "path": [
                "keys",
              ],
              "start": 0,
            },
          ],
          "start": 0,
        },
        {
          "depth": 0,
          "end": 4,
          "label": "owner",
          "links": [
            {
              "end": 3,
              "path": [
                "keys",
              ],
              "start": 2,
            },
          ],
          "start": 4,
        },
      ]
    `)
  })

  test('reports the calls, the value of a span instead of the calls inside it, and the count of values read', () => {
    const calls: RandomCall[] = []
    const tape = new RandomTape({
      streams: [{ path: [], values: [0, 2 ** 31, 2 ** 31] }],
      onCall: (call) => calls.push(call),
    })
    const random = tape.createSource(RUN_SEED)
    random.span('user', () => ({ age: random.int(18, 99), admin: random.bool() }))
    random.pick(['leader', 'follower'])
    random.int(-5, 5, { edgeCases: true })
    random.fork('network').bool()
    expect(
      calls.map(({ path, method, args, result, simplest, reads }) => ({
        path,
        method,
        args,
        result,
        simplest,
        reads,
      })),
    ).toEqual([
      {
        path: [],
        method: 'span',
        args: ['user'],
        result: { age: 18, admin: true },
        simplest: false,
        reads: 2,
      },
      {
        path: [],
        method: 'pick',
        args: [['leader', 'follower']],
        result: 'follower',
        simplest: false,
        reads: 3,
      },
      {
        path: [],
        method: 'int',
        args: [-5, 5, { edgeCases: true }],
        result: 0,
        simplest: true,
        reads: 6,
      },
      { path: ['network'], method: 'bool', args: [], result: false, simplest: true, reads: 7 },
    ])
  })

  test('counts the values that a run read outside of an outer span or many', () => {
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    random.span('user', () => ({ age: random.int(18, 99), id: random.fork('ids').uuid() }))
    random.many('jobs', () => random.int(0, 1000), { min: 1, max: 1 })
    expect(tape.readsOutsideValues).toBe(0)
    random.int(0, 10)
    random.fork('network').bool()
    expect(tape.readsOutsideValues).toBe(2)
  })

  test('recordRandomCall reports 1 call, and describes it only for a report', () => {
    const roll = (random: RandomSource) =>
      recordRandomCall(
        random,
        'rollDice',
        [2],
        () => random.int(1, 6) + random.int(1, 6),
        (sum) => `rollDice(2) gives ${sum}`,
      )
    const calls: RandomCall[] = []
    const tape = new RandomTape({ onCall: (call) => calls.push(call) })
    const sum = roll(tape.createSource(RUN_SEED))
    expect(calls).toEqual([
      {
        path: [],
        method: 'rollDice',
        args: [2],
        result: sum,
        simplest: false,
        reads: 2,
        description: `rollDice(2) gives ${sum}`,
      },
    ])
    // the same values without a tape, and no description without a report
    expect(roll(createRandomSource(RUN_SEED))).toBe(sum)
    let described = false
    recordRandomCall(
      new RandomTape().createSource(RUN_SEED),
      'rollDice',
      [],
      () => 1,
      () => {
        described = true
        return ''
      },
    )
    expect(described).toBe(false)
  })

  test('recordRandomCall reports 1 call also if the function reads another fork', () => {
    const calls: RandomCall[] = []
    const tape = new RandomTape({ onCall: (call) => calls.push(call) })
    const random = tape.createSource(RUN_SEED)
    const network = random.fork('network')
    recordRandomCall(random, 'send', [], () => network.int(0, 9))
    expect(calls.map(({ path, method }) => ({ path, method }))).toEqual([
      { path: [], method: 'send' },
    ])
  })

  test('a tape has 1 source, because each path has 1 stream', () => {
    const tape = new RandomTape()
    tape.createSource(RUN_SEED)
    expect(() => tape.createSource('0123456789abcdef')).toThrowErrorMatchingInlineSnapshot(
      `[Error: A random tape can have only 1 source.]`,
    )
  })

  test('a call with 1 possible result reads its values, and the tape records 0 for them', () => {
    const calls = (random: RandomSource) => [
      random.int(7, 7),
      random.int(7, 7, { edgeCases: true }),
      random.bool(0),
      random.bool(1),
      random.pick(['only']),
      random.weighted([
        ['drop', 0],
        ['deliver', 2],
      ]),
      random.many('items', (index) => index, { min: 2, max: 2 }),
      random.sample(['leader', 'follower'], 2).length,
    ]
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    const plain = createRandomSource(RUN_SEED)
    expect(calls(random)).toEqual([7, 7, false, true, 'only', 'deliver', [0, 1], 2])
    calls(plain)
    // the values of the seed after these calls are the same as without a tape
    expect(random.uint32()).toBe(plain.uint32())
    const [record] = tape.getRecords()
    expect(record.length).toBe(14)
    // the 1 value of `sample` before the last item
    expect(record.values.slice(0, 13).filter((value) => value !== 0)).toHaveLength(1)
  })

  test('a tape without "record" keeps no values, and "maxReportedCalls" limits the reports, not the count', () => {
    const calls: string[] = []
    const tape = new RandomTape({
      record: false,
      maxReportedCalls: 2,
      onCall: ({ method, reads }) => calls.push(`${method} ${reads}`),
    })
    const random = tape.createSource(RUN_SEED)
    const plain = createRandomSource(RUN_SEED)
    const values = (source: RandomSource) => [
      source.int(1, 6),
      source.span('user', () => [source.bool(), source.uuid()]),
      source.pick(['a', 'b']),
    ]
    expect(values(random)).toEqual(values(plain))
    expect(calls).toEqual(['int 1', 'span 6'])
    expect(tape.callCount).toBe(3)
    expect(tape.reads).toBe(7)
    expect(tape.getRecords()).toEqual([])
  })

  test('a source on a tape has the same random states as a plain source after the same calls', () => {
    function states(random: RandomSource) {
      trackRandomStates(random)
      const network = random.fork('network')
      random.int(0, 100)
      network.pick(['eu', 'us'])
      random.span('user', () => random.bool())
      return getRandomStates(random)
    }
    const plain = states(createRandomSource(RUN_SEED))
    expect(states(new RandomTape().createSource(RUN_SEED))).toEqual(plain)
    expect(states(new RandomTape({ record: false }).createSource(RUN_SEED))).toEqual(plain)
    // a replay of a kept tape also reads the values of its seed
    const kept = new RandomTape({ streams: [{ path: [], values: [7, 8] }], afterEnd: 'seed' })
    expect(states(kept.createSource(RUN_SEED))).toEqual(plain)
  })

  test('stops code that reads too many values after the end', () => {
    const tape = new RandomTape({ streams: [], maxExtraReads: 100 })
    const random = tape.createSource(RUN_SEED)
    expect(() => {
      while (!random.bool()) {
        // waits for a value that the tape never gives
      }
    }).toThrowErrorMatchingInlineSnapshot(
      `[Error: The test read more than 100 random values after the end of the tape.]`,
    )
  })

  test('getMismatch() reports each fork that reads another count of values than the tape has', () => {
    const streams = [
      { path: [], values: [7, 0, 3], length: 4 },
      { path: ['alice'], values: [5], length: 2 },
    ]
    const replay = (read: (random: RandomSource) => void, maxForks = 3) => {
      const tape = new RandomTape({ streams, afterEnd: 'seed' })
      read(tape.createSource(RUN_SEED))
      return tape.getMismatch(maxForks)
    }
    const readValues = (random: RandomSource, count: number) =>
      Array.from({ length: count }, () => random.uint32())
    expect(
      replay((random) => {
        readValues(random, 4)
        readValues(random.fork('alice'), 2)
      }),
    ).toBeUndefined()
    expect(replay((random) => random.uint32())).toEqual({
      forks: [
        { path: [], read: 1, recorded: 4 },
        { path: ['alice'], read: 0, recorded: 2 },
      ],
      count: 2,
    })
    expect(
      replay((random) => {
        readValues(random, 6)
        readValues(random.fork('alice'), 2)
      }),
    ).toEqual({ forks: [{ path: [], read: 6, recorded: 4 }], count: 1 })
    // the fork 'alice' is renamed to 'sender'
    expect(
      replay((random) => {
        readValues(random, 4)
        readValues(random.fork('sender'), 2)
      }),
    ).toEqual({
      forks: [
        { path: ['alice'], read: 0, recorded: 2 },
        { path: ['sender'], read: 2, recorded: 0 },
      ],
      count: 2,
    })
    // the other forks are only counted
    expect(
      replay((random) => {
        for (const label of ['sender', 'bank', 'broker']) {
          random.fork(label).uint32()
        }
      }, 2),
    ).toEqual({
      forks: [
        { path: [], read: 0, recorded: 4 },
        { path: ['alice'], read: 0, recorded: 2 },
      ],
      count: 5,
    })
    // a recorded tape has nothing to compare
    const recorded = new RandomTape()
    recorded.createSource(RUN_SEED).uint32()
    expect(recorded.getMismatch(3)).toBeUndefined()
  })

  test('getMismatch() reports a fork whose draws take another count of steps than the tape has', () => {
    class Timeout {}
    addRandomAdapter({
      label: 'timeout',
      test: (value): value is Timeout => value instanceof Timeout,
      generate: (_, random) => ({ value: random.int(10, 1000) }),
      // 0 has no candidates
      shrink: (_, value) => (value ? [{ value: 0 }, { value: Number(value) - 1 }] : []),
    })
    const replay = (steps: number[][], read: (random: RandomSource) => void) => {
      const tape = new RandomTape({
        streams: [
          { path: [], values: [7], steps },
          { path: ['network'], values: [3] },
        ],
      })
      read(tape.createSource(RUN_SEED))
      return tape.getMismatch(3)
    }
    const drawTimeouts = (random: RandomSource) => {
      random.draw('timeout', new Timeout())
      random.fork('network').uint32()
    }
    expect(replay([[1, 1, 0]], drawTimeouts)).toBeUndefined()
    // the second step gives 0, so the third step has no candidate
    expect(replay([[1, 0, 1]], drawTimeouts)).toEqual({
      forks: [{ path: [], read: 1, recorded: 1, steps: { taken: 2, recorded: 3 } }],
      count: 1,
    })
    // the test has no draw now
    expect(
      replay([[1, 1, 0]], (random) => {
        random.uint32()
        random.fork('network').uint32()
      }),
    ).toEqual({
      forks: [{ path: [], read: 1, recorded: 1, steps: { taken: 0, recorded: 3 } }],
      count: 1,
    })
  })

  test('each fork has the values that a draw with a shrinker read, also from another fork', () => {
    class Amount {}
    const seedForks = new WeakMap<RandomSource, RandomSource>()
    addRandomAdapter({
      label: 'amount',
      test: (value): value is Amount => value instanceof Amount,
      // the seeds are in a fork, so a new draw does not move the other values of the test
      generate: (_, random) => {
        let seeds = seedForks.get(random)
        if (!seeds) {
          seeds = random.fork('amounts')
          seedForks.set(random, seeds)
        }
        return { value: seeds.int(0, 1000) }
      },
      shrink: () => [],
    })
    const tape = new RandomTape()
    const random = tape.createSource(RUN_SEED)
    random.int(1, 99)
    random.draw('first amount', new Amount())
    random.draw('second amount', new Amount())
    expect(tape.getRecords().map(({ path, draws, fixed }) => ({ path, draws, fixed }))).toEqual([
      {
        path: ['amounts'],
        draws: [],
        fixed: [
          { start: 0, end: 1 },
          { start: 1, end: 2 },
        ],
      },
      {
        path: [],
        draws: [
          { start: 1, end: 1 },
          { start: 1, end: 1 },
        ],
        fixed: [],
      },
    ])
  })

  test('encodeRandomTape() and decodeRandomTape() keep the values', () => {
    const streams = [
      { path: [], values: [0, 1, 127, 128, 2 ** 32 - 1], length: 7 },
      { path: ['vitest:globals', 'vitest:clock'], values: [5], length: 1 },
      { path: ['ünïcode'], values: [], length: 16 },
    ]
    const text = encodeRandomTape(streams)
    expect(text).toMatch(/^[\w-]+$/)
    expect(decodeRandomTape(text)).toEqual(streams)
  })

  test('encodeRandomTape() and decodeRandomTape() keep the steps of the draws', () => {
    const text = encodeRandomTape([
      { path: [], values: [7], length: 1, steps: [[2, 0], [], [1]] },
      { path: ['network'], values: [1], length: 1, steps: [[], []] },
      { path: ['timers'], values: [], length: 2, steps: [[], [300]] },
    ])
    expect(decodeRandomTape(text)).toEqual([
      { path: [], values: [7], length: 1, steps: [[2, 0], [], [1]] },
      { path: ['network'], values: [1], length: 1 },
      { path: ['timers'], values: [], length: 2, steps: [[], [300]] },
    ])
    // a tape without steps has the same text as a tape of a test without draws
    expect(encodeRandomTape([{ path: [], values: [7], steps: [[]] }])).toBe('AQEAAQEH')
    expect(decodeRandomTape('AQEAAQEH')).toEqual([{ path: [], values: [7], length: 1 }])
    // the bytes of 1 stream with the value 7, then 1 list of steps: for stream 0, or for stream 1
    // that the tape does not have
    expect(decodeRandomTape('AQEAAQEHAQABAA')).toEqual([
      { path: [], values: [7], length: 1, steps: [[]] },
    ])
    expect(decodeRandomTape('AQEAAQEHAQEBAA')).toBeNull()
  })

  test('decodeRandomTape() returns null for steps that are not valid', () => {
    const encode = (...bytes: number[]) =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    // version 1 and 2 streams: the root with the value 7, and the fork "a" with the value 8
    const streams = [1, 2, 0, 1, 1, 7, 1, 1, 97, 1, 1, 8]
    // 2 streams have steps: stream 0 has 1 draw with the step 3, stream 1 has 1 draw without steps
    expect(decodeRandomTape(encode(...streams, 2, 0, 1, 1, 3, 1, 1, 0))).toEqual([
      { path: [], values: [7], length: 1, steps: [[3]] },
      { path: ['a'], values: [8], length: 1, steps: [[]] },
    ])
    const invalid = {
      'no stream has steps': [0],
      'more streams with steps than streams': [3, 0, 1, 0, 1, 1, 0, 1, 1, 0],
      'a stream without draws': [1, 0, 0],
      'stream 1 before stream 0': [2, 1, 1, 0, 0, 1, 0],
      'stream 0 two times': [2, 0, 1, 0, 0, 1, 0],
      'fewer steps than the count of steps': [1, 0, 1, 2, 3],
      'bytes after the steps': [1, 0, 1, 0, 9],
    }
    for (const [name, steps] of Object.entries(invalid)) {
      expect(decodeRandomTape(encode(...streams, ...steps)), name).toBeNull()
    }
  })

  test('decodeRandomTape() returns null for text that is not a tape', () => {
    expect(decodeRandomTape('not a tape')).toBeNull()
    // the bytes 2 and 0: an unknown version
    expect(decodeRandomTape('AgA')).toBeNull()
    // a tape that ends in the middle of a value
    const text = encodeRandomTape([{ path: [], values: [2 ** 32 - 1] }])
    expect(decodeRandomTape(text.slice(0, -2))).toBeNull()
    // the bytes 1, 0 and 0: version 1, 0 streams, and 1 more byte
    expect(encodeRandomTape([])).toBe('AQA')
    expect(decodeRandomTape('AQA')).toEqual([])
    expect(decodeRandomTape('AQAA')).toBeNull()
    // each number of a tape has at most 32 bits, also the count of values that a fork read
    const length = (count: number) =>
      decodeRandomTape(encodeRandomTape([{ path: [], values: [], length: count }]))
    expect(length(2 ** 32 - 1)).toEqual([{ path: [], values: [], length: 2 ** 32 - 1 }])
    expect(length(2 ** 32)).toBeNull()
    expect(length(2 ** 35 - 1)).toBeNull()
  })
})
