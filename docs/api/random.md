---
title: Random API
outline: deep
---

# Random <Version>5.2.0</Version> {#random}

A random source returns random values from a seed. Two sources with the same seed return the same values in the same order, so a run with the same [`seed`](/config/seed) option repeats the values of the previous run.

```ts
import { expect, test } from 'vitest'

test('JSON keeps every todo', ({ random }) => {
  const todos = random.many('todos', () => ({
    id: random.uuid(),
    done: random.bool(),
    priority: random.int(1, 5),
  }))

  expect(JSON.parse(JSON.stringify(todos))).toEqual(todos)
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

Each method reads the next numbers of the sequence and makes its result from them. `uint32()` returns one number as it is.
:::

See [Seeded Tests](/guide/seeded-tests/) for repeats, the replay of a failed seed, and shrinking.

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

[Shrinking](/guide/seeded-tests/shrinking) cannot simplify the values of a library that gets only a seed. See [`uint32`](#uint32).

## uint32

```ts
function uint32(): number
```

Returns an integer in `[0, 2^32)`. Use it as a numeric seed for a library that cannot read its numbers from the random source.

::: warning
A library that gets a seed makes its values with its own generator. A run with the same seed repeats these values, but [shrinking](/guide/seeded-tests/shrinking) cannot simplify them: it can only change the seed, and a different seed gives different values that are not simpler.

If the library accepts a function that returns random numbers, give it [`float`](#float) in place of a seed:

```ts
// shrinking can only change the seed
new Faker({ locale: [en, base], seed: random.uint32() })

// shrinking can simplify each value
new Faker({ locale: [en, base], randomizer: { next: () => random.float(), seed: () => {} } })
```

See [Reproducible Fake Data](/guide/recipes/reproducible-fake-data) for a faker fixture.
:::

Make a new instance of the library for each test, for example in a fixture. Do not seed a shared instance. Tests that run at the same time (see [`test.concurrent`](/api/test#test-concurrent)) use the same instance, so its values depend on the order of the calls.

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

[Shrinking](/guide/seeded-tests/shrinking) moves the integer toward 0.

## bigint

```ts
function bigint(min: bigint, max: bigint, options?: RandomNumberOptions): bigint
```

Returns a BigInt in `[min, max]`, like [`int`](#int), for a range of any size. Both `min` and `max` are possible results, and each integer has the same chance. A range of more than 2<sup>32</sup> values reads as many 32-bit numbers as it needs.

```ts
const amount = random.bigint(-(2n ** 128n), 2n ** 128n)
```

For a range of safe integers, it returns the same integers as `int`. With `edgeCases`, it returns the same edge cases as `int`: `min`, `max`, 0, 1 or -1 in 1 of 16 calls. [Shrinking](/guide/seeded-tests/shrinking) moves the BigInt toward 0, as for `int`.

## float

```ts
function float(min?: number, max?: number, options?: RandomNumberOptions): number
```

Returns a float in `[min, max)`, never `NaN`, `Infinity` or `-Infinity`. If `min` equals `max`, returns `min`. By default, `float()` returns a float in `[0, 1)` with 53 random bits, like `Math.random()`. Without `edgeCases`, `max - min` must be at most `Number.MAX_VALUE`. For example, `random.float(-Number.MAX_VALUE, Number.MAX_VALUE)` throws.

```ts
const price = random.float(0.5, 100)
```

Give `float` to a library that accepts a function in place of `Math.random()`, for example the `randomizer` of faker. Then the library reads its numbers from the random source, and [shrinking](/guide/seeded-tests/shrinking) can simplify its values. See [Reproducible Fake Data](/guide/recipes/reproducible-fake-data).

::: warning
With `edgeCases: true`, `float` spreads its values by their size, so very large, very small and subnormal floats are common. For example, a float in `[0.5, 1)` is as likely as a float in `[2 ** -1000, 2 ** -999)`. This helps to find bugs in code that formats, parses or serializes numbers, because such code often fails only for these floats, and a uniform choice almost never returns them.

Like [`int`](#int), `float` also returns one of these exact edge case values in 1 of 16 calls, if the range contains it:

- `min` and the largest float below `max`
- 0, and -0 if `min` is below 0 or is -0
- `Number.MIN_VALUE`, `Number.EPSILON`, `Number.MAX_SAFE_INTEGER` and their negatives

With `edgeCases: true`, `max - min` can be larger than `Number.MAX_VALUE`. For example, this call can return any finite float except `Number.MAX_VALUE`:

```ts
const value = random.float(-Number.MAX_VALUE, Number.MAX_VALUE, { edgeCases: true })
```

`float` never returns `Number.MAX_VALUE`, even as an edge case, because `max` is never a result and cannot be larger than `Number.MAX_VALUE`. To test with `Number.MAX_VALUE`, add it yourself:

```ts
const value = random.bool(1 / 16)
  ? Number.MAX_VALUE
  : random.float(-Number.MAX_VALUE, Number.MAX_VALUE, { edgeCases: true })
```

Do not use `edgeCases` for a probability, and do not give such a `float` to a library in place of `Math.random()`, because `random.float(0, 1, { edgeCases: true }) < 0.3` is true in about 98% of the calls.
:::

[Shrinking](/guide/seeded-tests/shrinking) moves the float toward 0, or toward the float nearest to 0 if the range does not contain 0.

## bool

```ts
function bool(probability?: number): boolean
```

Returns `true` with the given probability, from `0` to `1`. The default probability is `0.5`. `bool(0)` always returns `false`, and `bool(1)` always returns `true`.

```ts
const offline = random.bool(0.1) // true in 10% of the cases
```

## pick

```ts
function pick<T>(items: readonly T[]): T
```

Returns one item of the array. Each item has the same chance. Throws an error if array is empty.

```ts
const locale = random.pick(['en-US', 'de-DE', 'ja-JP'])
```

## weighted

```ts
function weighted<T>(entries: readonly (readonly [value: T, weight: number])[]): T
```

Returns one value from a list of `[value, weight]` entries. The chance of each value is its weight divided by the sum of all weights. A value with the weight `0` is never returned, but at least one weight must be greater than `0`.

```ts
// 'read' in 80% of the cases, 'write' in 15% and 'delete' in 5%
const operation = random.weighted([
  ['read', 80],
  ['write', 15],
  ['delete', 5],
])
```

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

Picks `count` items of the array at random, without picking the same item twice. The result is in a random order. If a value is at two positions of the array, the result can contain it twice. If `count` is larger than the length of the array, `sample` throws an error. The original array does not change.

```ts
const winners = random.sample(users, 3)
```

For a random count of items in their original order, use [`subset`](#subset).

## subset

```ts
function subset<T>(items: readonly T[]): T[]
```

Returns a random subset of the array, preserving the original item order. All subset sizes, from zero to the full array length, are equally likely. The original array does not change.

```ts
const offline = random.subset(['node-1', 'node-2', 'node-3', 'node-4'])
```

[Shrinking](/guide/seeded-tests/shrinking) can remove any item from the result. The simplest result is an empty array.

For an exact count of items in a random order, use [`sample`](#sample).

## bytes

```ts
function bytes(length: number): Uint8Array
```

Returns a new `Uint8Array` with `length` random bytes.

```ts
const key = random.bytes(32)
```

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
function string(
  length: number | RandomLengthOptions,
  alphabet?: string | readonly string[],
): string

interface RandomLengthOptions {
  min?: number // default: 0
  max?: number // default: Infinity
}
```

Returns a string of characters from the alphabet. Each character of the alphabet has the same chance. The default alphabet has the 95 printable ASCII characters, from the space to `~`.

```ts
const password = random.string(12)
const code = random.string(6, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789')
```

When `length` is a number, the string has exactly that many characters. When it is an object, the length is random, from `min` to `max`. In general, short strings are more frequent than long ones.

[Shrinking](/guide/seeded-tests/shrinking) replaces characters with those that come earlier in the alphabet. It can remove them only from a string of random length, down to `min` characters:

```ts
// shrinking can remove any character
const text = random.string({ max: 20 })

// shrinking keeps the 20 characters
const text = random.string(20)
```

A string alphabet is split into code points, as `[...alphabet]` does. A character that is made of several code points becomes several characters of the alphabet, and the result can contain its parts alone: a skin tone without its emoji, half of a flag, or an accent without its letter. In an array, each item is one character:

```ts
const reaction = random.string(3, ['👍🏽', '🇺🇸', '👨‍👩‍👧'])
// '\r\n' is one line break, so the text never has a lone '\r'
const text = random.string({ max: 50 }, ['a', ' ', '\n', '\r\n'])
```

The count is in characters of the alphabet, not in the UTF-16 code units of `.length`: `random.string(3, ['👍🏽'])` has a `.length` of 12.

## fork

```ts
function fork(label: string): RandomSource
```

Returns a new random source. Its values depend only on the seed of the parent and the label, not on the values that the parent returned before. Use a fork for each part of a test, so that a new call in one part does not change the values in the other parts:

```ts
import { expect, test } from 'vitest'

test('JSON keeps users and orders', ({ random }) => {
  const users = random.fork('users')
  const orders = random.fork('orders')
  const data = {
    users: users.many('users', () => ({ id: users.uuid(), age: users.int(18, 99) })),
    // a new call in `orders` does not change the values of `users`
    orders: orders.many('orders', () => ({ items: orders.int(1, 5) })),
  }
  expect(JSON.parse(JSON.stringify(data))).toEqual(data)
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
  options?: RandomManyOptions<T>,
): T[]

interface RandomManyOptions<T> {
  min?: number // default: 0
  max?: number // default: Infinity
  unique?: boolean | ((item: T) => unknown) // default: false
}
```

Returns an array of random length with the results of `fn`, which gets the index of the item. The label names the array in the output of [shrinking](/guide/seeded-tests/shrinking) and in [`examples`](/api/test#examples):

::: code-group

```ts [src/queue.test.ts]
import { expect, test } from 'vitest'
import { enqueue } from './queue.js'

test('the queue keeps every job', ({ random }) => {
  const jobs = random.many('jobs', () => random.int(1, 1000), { max: 20 })
  expect(enqueue(jobs)).toEqual(jobs)
})
```

```js [src/queue.js]
export function enqueue(jobs) {
  return jobs.filter(size => size <= 500)
}
```

:::

The array has from `min` to `max` items. In general, short arrays are more frequent than long ones. The simplest array has `min` items.

If you pick the length first and then make the items, [shrinking](/guide/seeded-tests/shrinking) can remove items only from the end of the array. With `many`, it can remove any item:

```ts
// shrinking can remove any job
const jobs = random.many('jobs', () => random.int(1, 1000))

// shrinking can remove only the last jobs
const length = random.int(0, 10)
const jobs = Array.from({ length }, () => random.int(1, 1000))
```

With `unique: true`, each item will appear only once in the array. If `fn` returns an item that the array already has, `many` does not add it and calls `fn` again with the same index:

```ts
const ports = random.many('ports', () => random.int(1024, 65535), { min: 3, unique: true })
```

Items are compared as the keys of a `Map`, so 2 objects with the same properties are different items. For objects, pass a function that returns the value that must be different:

```ts
const users = random.many(
  'users',
  () => ({ id: random.uuid(), name: random.pick(['Alice', 'Bob', 'Carol']) }),
  { unique: user => user.name },
)
```

`many` stops when `fn` returned more than 3 duplicates and more than 2 for each item of the array. It then returns the array, or throws an error if the array has fewer than `min` items.

In a test with [`examples`](/api/test#examples), `many` returns the value of the example with its label.

## span

```ts
function span<T>(label: string, fn: () => T): T
```

Calls `fn` and returns its result. The numbers that `fn` reads are one part of the input, so [shrinking](/guide/seeded-tests/shrinking) removes or simplifies the whole part, and the values after it keep their meaning:

```ts
import type { RandomSource } from 'vitest'

function createUser(random: RandomSource) {
  return random.span('user', () => ({
    name: random.pick(['Alice', 'Bob', 'Carol']),
    age: random.int(18, 99),
  }))
}
```

Without the span, shrinking can remove only the name and keep the age. Then the number for the age picks the name, and the next users get other values.

You need a span only for a value that several calls make. A single call, for example `random.int()`, is already one part.

The label also names the value in the output of shrinking and in [`examples`](/api/test#examples). In a test with examples, `span` returns the value of the example with its label and does not call `fn`.

::: warning
The labels of `span`, `many`, `draw` and `fork` cannot start with `$`, because `$label` is the key of a label that runs more than once in an example. These methods throw a `TypeError` for such a label.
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

::: warning
`fn` must not be async. During an `await`, other code can read numbers from the same source, and these numbers would become a part of the span. `span` throws a `TypeError` if `fn` returns a promise.
:::

## draw

```ts
function draw<T>(label: string, source: RandomDrawable<T>[keyof RandomDrawable<T>]): T
function draw<T>(label: string, source: T): T
```

Returns a value from a generator of another library, for example an arbitrary of [fast-check](https://fast-check.dev/). The library, or your setup file, registers an adapter with [`vi.addRandomAdapter`](/api/vi#vi-addrandomadapter). The adapter reads its numbers from the random source, so the value comes from the seed of the test:

```ts
import fc from 'fast-check'
import { expect, test } from 'vitest'

test('reversing twice gives the same array', { repeats: 99 }, ({ random }) => {
  const numbers = random.draw('numbers', fc.array(fc.integer()))
  expect(numbers.toReversed().toReversed()).toEqual(numbers)
})
```

If the adapter provides `shrink`, Vitest can reuse the value returned by `draw` to try simpler inputs during [shrinking](/guide/seeded-tests/shrinking).

Treat the generated value as read-only. In this example, `toReversed()` returns a new array, while `reverse()` would change `numbers`. If the code under test changes the array, pass it a copy such as `[...numbers]`.

The label names the value in the output of shrinking and in [`examples`](/api/test#examples). In a test with examples, `draw` returns the value of the example with its label and does not call the adapter.

See [Property-Based Tests with the Vitest Seed](/guide/recipes/property-based-seed) for the adapter of fast-check.

If no adapter accepts `source`, `draw` returns `source` as it is. The value is then a default that an example can replace:

```ts
// 5, or the value of `retries` in an example
const retries = random.draw('retries', 5)
```
