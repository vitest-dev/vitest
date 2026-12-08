---
title: Random API
outline: deep
---

# Random <Experimental /> <Version type="experimental">5.2.0</Version> {#random}

A random source returns random values from a seed. Two sources with the same seed return the same values in the same order, so a run with the same [`seed`](/config/seed) option repeats the values of the previous run.

If a test fails, the [search for a smaller input](/guide/seeded-tests#shrink-a-failure) can find simpler values that fail in the same way. The search is off by default. Turn it on with the [`shrink`](/config/shrink) option.

```ts
import { expect, test } from 'vitest'

test('the queue keeps the order of messages', async ({ random }) => {
  const queue = new Queue()
  const messages = random.sample(['create', 'update', 'delete', 'archive'], 3)

  for (const message of messages) {
    await queue.push(message, { delay: random.int(0, 50) })
  }

  expect(await queue.drain()).toEqual(messages)
})
```

There are 3 ways to get a random source:

| Where                                                                                    | API                                                               |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| A test, its `beforeEach`, `afterEach` and `aroundEach` hooks, and fixtures of test scope | [`context.random`](/guide/test-context#random)                    |
| Suite hooks, fixtures of file or worker scope, setup files                               | [`vi.createRandom`](/api/vi#vi-createrandom)                      |
| A [global setup file](/config/globalsetup)                                               | [`project.createRandom`](/api/advanced/test-project#createrandom) |

The type of a random source is `RandomSource`:

```ts
import type { RandomSource } from 'vitest'
```

Each call reads the next numbers of the source. If you add a call, the calls after it return different values. To keep the values of one part of a test when another part changes, use [`fork`](#fork).

::: info
A random source is a [`xoshiro128**`](https://prng.di.unimi.it/) generator that makes a sequence of 32-bit numbers. Its 128-bit state comes from 2 outputs of splitmix64 on the 64-bit seed. A fork gets its seed from the seed of the parent and the label, so it reads no numbers from the parent.

Each method reads the next numbers of the sequence and makes its result from them. `uint32()` returns 1 number as it is.
:::

See [Seeded Tests](/guide/seeded-tests) for repeats and the replay of a failed seed.

## seed

```ts
const seed: string
```

The seed of the random source as 16 lowercase hexadecimal digits. The [`seed`](/config/seed) option shows the inputs that Vitest uses to derive it.

You can use it as a string seed for other libraries:

```ts
import seedrandom from 'seedrandom'
import { test as baseTest } from 'vitest'

export const test = baseTest.extend('rng', ({ random }) => {
  return seedrandom(random.fork('seedrandom').seed)
})
```

## uint32

```ts
function uint32(): number
```

Returns an integer in `[0, 2^32)`. Use it as a numeric seed for other libraries:

```ts
import { base, en, Faker } from '@faker-js/faker'
import { test as baseTest } from 'vitest'

export const test = baseTest.extend('faker', ({ random }) => {
  return new Faker({ locale: [en, base], seed: random.fork('faker').uint32() })
})
```

Create a new instance of the library for each test. Tests that run at the same time (see [`test.concurrent`](/api/test#test-concurrent)) share a global instance, so its values depend on the order of the tests.

With a numeric seed, the library uses its own generator, so the [search for a smaller input](/guide/seeded-tests#shrink-a-failure) cannot make its values smaller. faker can read its numbers from the random source with a `randomizer`:

```ts
import { base, en, Faker } from '@faker-js/faker'
import { test as baseTest } from 'vitest'

export const test = baseTest.extend('faker', ({ random }) => {
  const source = random.fork('faker')
  return new Faker({
    locale: [en, base],
    randomizer: { next: () => source.next(), seed: () => {} },
  })
})
```

## int

```ts
function int(min: number, max: number, options?: RandomNumberOptions): number

interface RandomNumberOptions {
  edgeCases?: boolean // default: false
}
```

Returns an integer in `[min, max]`. Both `min` and `max` are possible results, and each integer has the same chance.

```ts
const port = random.int(1024, 65535)
```

::: warning
With `edgeCases: true`, 1 of 16 calls returns an edge case: `min`, `max`, 0, 1 or -1, if the range contains it. Bugs often occur at these values, but in a large range, a uniform choice almost never selects them. Use it for the inputs of the code that you test:

```ts
// 0, 1 or 1000 is the size in about 1 of 16 repeats
const size = random.int(0, 1000, { edgeCases: true })
```

Do not use it for a probability or for IDs: `random.int(1, 100, { edgeCases: true }) <= 5` is true in about 8% of the calls, not in 5%. For a probability, use [`bool`](#bool). For a seed of another library, use [`uint32`](#uint32).
:::

[Shrinking](/guide/seeded-tests#shrink-a-failure) moves the integer toward 0.

Throws a `RangeError` if `min` or `max` is not a safe integer, or if `min` is greater than `max`. Throws a `TypeError` if `edgeCases` is not a boolean.

## float

```ts
function float(min?: number, max?: number, options?: RandomNumberOptions): number
```

Returns a float in `[min, max)`. If `min` equals `max`, returns `min`. By default, `float()` returns a float in `[0, 1)` with 53 random bits, like `Math.random()`.

```ts
const price = random.float(0.5, 100)
```

::: warning
With `edgeCases: true`, as for [`int`](#int), 1 of 16 calls returns an edge case: `min`, 0 if the range contains it, or the largest float below `max`, for example `0.9999999999999999` for `float(0, 1)`.
:::

Throws a `RangeError` if `min` or `max` is not a finite number, if `min` is greater than `max`, or if `max - min` is greater than `Number.MAX_VALUE`. Throws a `TypeError` if `edgeCases` is not a boolean.

## bool

```ts
function bool(probability?: number): boolean
```

Returns `true` with the given probability, from `0` to `1`. The default probability is `0.5`. `bool(0)` always returns `false`, and `bool(1)` always returns `true`.

```ts
const offline = random.bool(0.1) // true in 10% of the cases
```

Throws a `RangeError` if the probability is not between `0` and `1`.

## pick

```ts
function pick<T>(items: readonly T[]): T
```

Returns one item of the array. Each item has the same chance.

```ts
const locale = random.pick(['en-US', 'de-DE', 'ja-JP'])
```

Throws a `RangeError` if the array is empty.

## weighted

```ts
function weighted<T>(entries: readonly (readonly [value: T, weight: number])[]): T
```

Returns one value from a list of `[value, weight]` entries. The chance of each value is its weight divided by the sum of all weights. A value with the weight `0` is never returned.

```ts
// 'read' in 80% of the cases, 'write' in 15% and 'delete' in 5%
const operation = random.weighted([
  ['read', 80],
  ['write', 15],
  ['delete', 5],
])
```

Throws a `RangeError` if a weight is negative or not finite, if the sum of the weights is greater than `Number.MAX_VALUE`, or if no weight is greater than `0`.

## shuffle

```ts
function shuffle<T>(items: readonly T[]): T[]
```

Returns a shuffled copy of the array. Each order has the same chance. The original array does not change.

```ts
const events = random.shuffle(['connect', 'message', 'close'])
```

## sample

```ts
function sample<T>(items: readonly T[], count: number): T[]
```

Returns `count` items from different positions of the array, in a random order. If a value is at 2 positions of the array, the result can contain it 2 times. The original array does not change.

```ts
const winners = random.sample(users, 3)
```

For a random count of items in their original order, use [`subset`](#subset).

Throws a `RangeError` if `count` is not an integer from `0` to the length of the array.

## subset

```ts
function subset<T>(items: readonly T[]): T[]
```

Returns a random subset of the array, preserving the original item order. All subset sizes, from zero to the full array length, are equally likely. The original array does not change.

```ts
const offline = random.subset(['node-1', 'node-2', 'node-3', 'node-4'])
```

For an exact count of items in a random order, use [`sample`](#sample).

## bytes

```ts
function bytes(length: number): Uint8Array
```

Returns a new `Uint8Array` with `length` random bytes.

```ts
const key = random.bytes(32)
```

Throws a `RangeError` if `length` is not an integer of `0` or more.

## uuid

```ts
function uuid(): string
```

Returns a [version 4 UUID](https://www.rfc-editor.org/rfc/rfc9562#section-5.4) in lowercase, in the format of `crypto.randomUUID()`.

```ts
const user = { id: random.uuid(), name: 'Alice' }
```

## string

```ts
function string(length: number, alphabet?: string | readonly string[]): string
```

Returns a string of characters from the alphabet. Each character of the alphabet has the same chance. The default alphabet has the 95 printable ASCII characters, from the space to `~`.

```ts
const password = random.string(12)
const code = random.string(6, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789')
```

A string alphabet is split into code points, as `[...alphabet]` does. A character that is made of several code points becomes several characters of the alphabet, and the result can contain its parts alone: a skin tone without its emoji, half of a flag, or an accent without its letter. In an array, each item is one character:

```ts
const reaction = random.string(3, ['👍🏽', '🇺🇸', '👨‍👩‍👧'])
// '\r\n' is one line break, so the text never has a lone '\r'
const text = random.string(50, ['a', ' ', '\n', '\r\n'])
```

The count is in characters of the alphabet, not in the UTF-16 code units of `.length`: `random.string(3, ['👍🏽'])` has a `.length` of 12.

## fork

```ts
function fork(label: string): RandomSource
```

Returns a new random source. Its values depend only on the seed of the parent and the label, not on the values that the parent returned before. Use a fork for each part of a test, so that a new call in one part does not change the values in the other parts:

```ts
import { test } from 'vitest'

test('the cluster elects one leader', async ({ random }) => {
  const network = new SimulatedNetwork(random.fork('network'))
  const faults = new FaultInjector(random.fork('faults'))
  // a new call in `faults` does not change the delays of `network`
  await runCluster({ network, faults })
})
```

A label can only be used once as a random source. A second fork with the same label would return the same values as the first fork, so Vitest throws an error:

```ts
import type { RandomSource } from 'vitest'
import { test } from 'vitest'

function createUser(random: RandomSource) {
  const values = random.fork('user')
  return { id: values.uuid(), age: values.int(18, 99) }
}

test('creates two users', ({ random }) => {
  const alice = createUser(random)
  // Error: random.fork("user") was already called on the random source with the seed ...
  const bob = createUser(random)
})
```

To make many values of one kind, put a name or an index in the label:

```ts
function createUser(random: RandomSource, name: string) {
  const values = random.fork(`user:${name}`)
  return { id: values.uuid(), age: values.int(18, 99) }
}
```

A library that forks a random source should put its package name in the label. Vitest uses labels that start with `vitest:`.

## many

```ts
function many<T>(
  label: string,
  fn: (index: number) => T,
  options?: RandomManyOptions,
): T[]

interface RandomManyOptions {
  min?: number // default: 0
  max?: number // default: Infinity
  average?: number // default: the larger of `min + 5` and `2 * min`, at most `(min + max) / 2`
}
```

Returns an array with the results of `fn`, which gets the index of the item. Before each item, `many` reads 1 number that decides if the array gets 1 more item. The label names the array in the output of the [search](/guide/seeded-tests#shrink-a-failure), as the label of [`span`](#span) does:

```ts
import { expect, test } from 'vitest'

test('the queue keeps every job', ({ random }) => {
  const jobs = random.many('jobs', () => ({ size: random.int(1, 1000) }), { max: 20 })
  expect(enqueue(jobs)).toEqual(jobs)
})
```

The array has at least `min` and at most `max` items, and `average` items on average. When the number before an item is 0, the array ends, but never before it has `min` items. Thus the simplest array has `min` items.

Use `many` for arrays of random length. If you pick the length first and then make the items, the [search for a smaller input](/guide/seeded-tests#shrink-a-failure) can remove items only from the end of the array. With `many`, it can remove any item:

```ts
// shrinking can remove any job
const jobs = random.many('jobs', () => random.int(1, 1000))

// the search can remove only the last jobs. If it removes the numbers of the
// 2nd job, the length stays the same, and the next jobs move 1 place forward.
const length = random.int(0, 10)
const jobs = Array.from({ length }, () => random.int(1, 1000))
```

In a test with [`examples`](/api/test#examples), `many` returns the value of the example with its label.

Throws a `TypeError` if `label` is not a string. Throws a `RangeError` if `min` is not an integer of `0` or more, if `max` is not an integer or `Infinity`, if `min` is above `max`, or if `average` is not a finite number between `min` and `max`. Throws a `TypeError` if `fn` returns a promise, see [`span`](#span).

## span

```ts
function span<T>(label: string, fn: () => T): T
```

Calls `fn` and returns its result. The numbers that `fn` reads are one part of the input, so [shrinking](/guide/seeded-tests#shrink-a-failure) removes or simplifies the whole part, and the values after it keep their meaning:

```ts
import type { RandomSource } from 'vitest'

function createUser(random: RandomSource) {
  return random.span('user', () => ({
    name: random.pick(['Alice', 'Bob', 'Carol']),
    age: random.int(18, 99),
  }))
}
```

Without the span, the search can remove only the name and keep the age. Then all values after it move 1 place: the number for the age picks the name, and the next users get other values.

You need a span only for a value that several calls make. A single call, for example `random.int()`, is already one part.

The label also names the value in the output of shrinking and in [`examples`](/api/test#examples). In a test with examples, `span` returns the value of the example with its label and does not call `fn`.

::: warning
The labels of `span`, `many` and `fork` cannot start with `$`, because `$label` is the key of a label that runs more than once in an example. These methods throw a `TypeError` for such a label.
:::

A span can contain spans with the same label. Then shrinking can also replace a part with a part of the same label inside it, for example a node of a tree with one of its child nodes:

```ts
import type { RandomSource } from 'vitest'

interface TreeNode {
  value: number
  children: TreeNode[]
}

function createTree(random: RandomSource, depth = 0): TreeNode {
  return random.span('node', () => ({
    value: random.int(0, 100),
    children: depth < 3 ? random.many('children', () => createTree(random, depth + 1), { max: 3 }) : [],
  }))
}
```

If a test fails for a deep tree, shrinking can replace the root with the child node that has the failure, and so remove the other branches in a single step.

The output of shrinking shows the value that `fn` returned, not the calls inside it. A long value shows only its first properties:

```
     Values  user → { name: 'Carol', age: 51 }
```

In a run that records no random values, for example a run that passes, `span` only calls `fn`.

::: warning
`fn` must not be async. During an `await`, other code can read numbers from the same source, and these numbers would become a part of the span. `span` throws a `TypeError` if `fn` returns a promise.
:::
