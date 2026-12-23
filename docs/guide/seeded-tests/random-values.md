---
title: Random Values | Seeded Tests
outline: deep
---

# Random Values {#random-values}

Every test has a random source of its own, [`context.random`](/api/random). Ask it for a value in each place where the test would use a constant:

```ts [src/date.test.ts]
import { expect, test } from 'vitest'

test('a time survives a round trip through ISO text', ({ random }) => {
  const time = random.int(0, Date.UTC(2100, 0, 1))
  expect(Date.parse(new Date(time).toISOString())).toBe(time)
})
```

`random.int(0, Date.UTC(2100, 0, 1))` returns a different time on every run, so with time the test checks moments that you would not write by hand. The source also makes floats, BigInts, booleans, strings, UUIDs, arrays, and picks from a list. The [Random API](/api/random) describes all methods.

## What to Assert {#what-to-assert}

A test with a fixed input compares the result with a value that you worked out by hand. With a random input you do not know the result before the test runs, so there is nothing to write into `toBe()`. The answer is to assert something that is true for every input. Most tests with random values use one of these patterns.

### A Round Trip {#a-round-trip}

Many functions come in pairs that undo each other: format and parse, encode and decode, serialize and deserialize, write and read. If you run both, you must get the input back.

The test at the top of this page is a round trip. It needs no expected string for any time. It fails if `toISOString` loses information, for example the milliseconds, and also if `Date.parse` reads the string in a different way than `toISOString` wrote it.

### A Rule for the Result {#a-rule-for-the-result}

Often you cannot say what the result is, but you can say what is true about it. A sorted array has the same items as the input, and no item is smaller than the one before it. A discount never makes a price negative. The shares of a bill add up to the total:

::: code-group

```ts [src/bill.test.ts]
import { expect, test } from 'vitest'
import { splitBill } from './bill.js'

test('the shares add up to the total', { repeats: 99 }, ({ random }) => {
  const total = random.int(0, 100_000)
  const people = random.int(1, 10)

  const shares = splitBill(total, people)

  expect(shares).toHaveLength(people)
  expect(shares.reduce((sum, share) => sum + share, 0)).toBe(total)
})
```

```js [src/bill.js]
// the first shares get one more cent until the rest is used up
export function splitBill(total, people) {
  const share = Math.floor(total / people)
  const rest = total - share * people
  return Array.from({ length: people }, (_, i) => (i < rest ? share + 1 : share))
}
```

:::

A good rule is one that a wrong result breaks. The length check alone would pass for shares of zero, so the test also checks the sum. This second rule finds a `splitBill` that rounds each share: 1 cent between 2 people then gives 2 shares of 1 cent.

When one rule is not enough to describe the result, look for a few rules that describe it together.

### The Same Result as a Simple Model {#the-same-result-as-a-simple-model}

Code is often complex because it must be fast, or because it keeps its data in a special form. A simple version that gives the same answers is then easy to write: a `Map` for a cache, `Array.prototype.filter` for a search index, the old implementation for a rewrite. Give both the same input, and compare what they return.

This pattern works best with a random sequence of operations. The test below makes a list of steps, applies each step to a cart and to a plain `Map`, and compares the two after every step:

::: code-group

```ts [src/cart.test.ts]
import { expect, test } from 'vitest'
import { Cart } from './cart.js'

test('the cart counts its items', { repeats: 99 }, ({ random }) => {
  const cart = new Cart()
  const model = new Map<string, number>()

  const steps = random.many('steps', () => ({
    type: random.pick(['add', 'remove']),
    sku: random.pick(['apple', 'bread', 'milk']),
    quantity: random.int(1, 5),
  }))

  for (const step of steps) {
    if (step.type === 'add') {
      cart.add(step.sku, step.quantity)
      model.set(step.sku, (model.get(step.sku) ?? 0) + step.quantity)
    }
    else {
      cart.remove(step.sku)
      model.delete(step.sku)
    }
    const expected = [...model.values()].reduce((sum, quantity) => sum + quantity, 0)
    expect(cart.count).toBe(expected)
  }
})
```

```js [src/cart.js]
// keeps a running count, so that `count` does not loop over the items
export class Cart {
  #quantities = new Map()
  count = 0

  add(sku, quantity) {
    this.#quantities.set(sku, (this.#quantities.get(sku) ?? 0) + quantity)
    this.count += quantity
  }

  remove(sku) {
    this.count -= this.#quantities.get(sku) ?? 0
    this.#quantities.delete(sku)
  }
}
```

:::

Because the test compares after each step, a failure stops at the step that broke the cart, and not at the end of a long sequence.

The steps come from one labeled [`many`](/api/random#many) call, so [shrinking](/guide/seeded-tests/shrinking) can remove them one by one. For a cart that subtracts 1 where it must subtract the quantity, shrinking leaves only the 2 steps that the bug needs:

```ts
examples: [{
  steps: [
    { type: 'add', sku: 'milk', quantity: 2 },
    { type: 'remove', sku: 'milk', quantity: 1 },
  ],
}]
```

### No Error for a Valid Input {#no-error-for-a-valid-input}

The simplest assertion is that the code finishes. It needs no knowledge of the result, and it still finds crashes and errors that the code must not throw:

::: code-group

```ts [src/layout.test.ts]
import { expect, test } from 'vitest'
import { layout } from './layout.js'

test('the layout accepts every list of widths', { repeats: 99 }, ({ random }) => {
  const widths = random.many('widths', () => random.int(1, 500))
  const columns = random.int(1, 4)
  expect(() => layout(widths, { columns })).not.toThrow()
})
```

```js [src/layout.js]
// puts the widths in rows of `columns` items
export function layout(widths, { columns }) {
  const rows = []
  for (let i = 0; i < widths.length; i += columns) {
    rows.push(widths.slice(i, i + columns))
  }
  return rows
}
```

:::

Start with this assertion when you add random inputs to code that you do not know well, and add a rule for the result later.

### Mistakes to Avoid {#mistakes-to-avoid}

- **Do not repeat the code under test in the assertion.** If the test computes the expected value with the same formula as the code, both have the same bug and the test passes. Use a rule or a simpler model.
- **Do not make the rule weaker until the test passes.** A failure with a strange input is often a real bug. [Leave out an input](#valid-inputs) only if the code never gets it outside of the test.
- **Do not mix in values that the seed does not control.** A call to `Math.random()` or `new Date()` in the test gives the failed run an input that the seed cannot repeat. Use `context.random`, [fake random functions](/guide/seeded-tests/fake-random) and [fake time](/guide/seeded-tests/fake-time).
- **Do not make every value different by accident.** `random.int(0, 1_000_000)` almost never returns the same number 2 times, so a bug with 2 equal IDs, names or prices never shows. Pick from a small list when equal values matter, for example `random.pick(['Alice', 'Bob', 'Carol'])`.
- **Do not expect a wide range to reach its limits.** In `random.int(0, 1000)`, the value 0 comes up about once in 1000 calls. Use [`edgeCases: true`](/api/random#int) for a range whose limits matter, and [`examples`](/guide/seeded-tests/kept-seeds#examples) with a [`span`](/api/random#span) for one value that you know.
- **Do not expect large inputs by default.** [`random.many()`](/api/random#many) makes 5 items on average, so a bug that needs 100 items rarely shows. Set `min` when the size matters, for example `random.many('jobs', fn, { min: 100 })`. Shrinking then keeps at least 100 items.

## Valid Inputs {#valid-inputs}

Often only a part of the possible values is a valid input: a month from 1 to 12, 2 different users, an index that exists in a list. Build these values with the arguments of the random methods and with plain code. Every run then tests a valid input, and [shrinking](/guide/seeded-tests/shrinking) also makes only valid ones, because it runs the same code again with numbers nearer to 0.

### Build a Valid Value {#build-a-valid-value}

**Limit the range or the size.** The arguments of a method are the first place for a rule:

```ts
// a month from 1 to 12
const month = random.int(1, 12)

// a list with at least one item
const items = random.many('items', () => random.int(0, 99), { min: 1 })
```

**Pick from the valid values.** If the valid values are few, list them. [`sample`](/api/random#sample) takes items from different positions, so the 2 users are different. For a list of different values, set `unique` of [`many`](/api/random#many):

```ts
const status = random.pick(['draft', 'sent', 'paid'])
const [sender, receiver] = random.sample(['Alice', 'Bob', 'Carol'], 2)
const ports = random.many('ports', () => random.int(1024, 65535), { unique: true })
```

**Transform a value.** Make a value of the right shape from any value:

```ts
// an even number from 0 to 100
const even = random.int(0, 50) * 2

// a range whose start is not after its end
const [start, end] = [random.int(0, 100), random.int(0, 100)].toSorted((a, b) => a - b)
```

**Use one value to choose the next.** A later value can depend on an earlier one. When shrinking makes the list shorter, the index comes from the range of the shorter list, so it stays valid:

```ts
const items = random.many('items', () => random.int(0, 99), { min: 1 })
// an index that exists in this list
const index = random.int(0, items.length - 1)
```

**Reach a state through operations.** A valid state is a state that the code can reach. Make it with the operations of the code, and choose each operation from what the current state allows. The [cart test](#the-same-result-as-a-simple-model) above can remove an item that is not in the cart. To remove only items that the cart has, pick one from the model at the time of the step:

```ts
for (const step of steps) {
  if (step.type === 'remove' && model.size > 0) {
    // an item that the cart has now
    const sku = random.pick([...model.keys()])
    cart.remove(sku)
    model.delete(sku)
  }
  else {
    cart.add(step.sku, step.quantity)
    model.set(step.sku, (model.get(step.sku) ?? 0) + step.quantity)
  }
  // ...
}
```

### Test the Invalid Values Too {#test-the-invalid-values-too}

If the code must reject some inputs, these inputs are not a waste of runs. Keep them, and assert the error:

```ts
import { expect, test } from 'vitest'

test('toFixed accepts up to 100 digits', { repeats: 99 }, ({ random }) => {
  const digits = random.int(0, 120)
  if (digits > 100) {
    expect(() => (1).toFixed(digits)).toThrow(RangeError)
  }
  else {
    expect((1).toFixed(digits)).toHaveLength(digits === 0 ? 1 : digits + 2)
  }
})
```

The test then checks both sides of the rule. Add [`expect.sometimes`](/guide/seeded-tests/many-seeds#check-that-the-seeds-reach-a-case) to check that the repeats reach each side.

### When You Cannot Build It {#when-you-cannot-build-it}

Some rules are hard to build into the value. Then use one of these 2 ways. Both cost runs or time, so use them for rules that most values meet.

**Draw again.** Read values in a loop until one fits. The loop is a part of the test, so the same seed repeats the same draws, and shrinking also gets only values that fit:

```ts
// a day from Monday to Friday
let day: Date
do {
  day = new Date(random.int(Date.UTC(2024, 0, 1), Date.UTC(2025, 0, 1)))
} while (day.getUTCDay() === 0 || day.getUTCDay() === 6)
```

Each value that does not fit costs one more draw, and Vitest does not limit the loop. A condition that is never true runs until the test times out.

**Skip the run.** Call [`skip()`](/guide/test-context#skip) of the test context when the values together break the rule. In a test with [`repeats`](/guide/seeded-tests/many-seeds), it skips only the current run:

```ts
import { expect, test } from 'vitest'

test('Heron\'s formula gives a positive area', { repeats: 99 }, ({ random, skip }) => {
  const a = random.int(1, 100)
  const b = random.int(1, 100)
  const c = random.int(1, 100)
  skip(a + b <= c || a + c <= b || b + c <= a, 'not a triangle')
  const s = (a + b + c) / 2
  expect(s * (s - a) * (s - b) * (s - c)).toBeGreaterThan(0)
})
```

A skipped run tests nothing, but it counts as one of the runs. About half of these random sides make no triangle, so 100 repeats check only about 50 triangles. Shrinking treats a skipped input as an input that does not fail. See [Repeats](/guide/seeded-tests/limits-and-rules#repeats) for the other effects of `skip()`.

Do not use `return` in place of `skip()`. A run that returns early passes, and the report does not show that it checked nothing.

## The Seed of the Run {#the-seed-of-the-run}

All random values of a run come from one seed. If you do not set the [`seed`](/config/seed) option, Vitest makes a new seed for each run, and prints it in the summary:

<<< ./snippets/run-seed.ansi [Output]

Give the seed back to Vitest to get the same values again, for example to repeat a run that failed:

```sh
vitest --seed 158412337095872
```

You can also set [`seed`](/config/seed#a-new-seed-on-every-run) in the config. Every run then uses the same values.

::: warning
A fixed seed gives the same values on every run, so the tests do not check new values. They cannot find a failure that only other values show.

To get new values for each commit and the same values when a CI job runs again, use the commit hash as the seed. See [Seeds in CI](/config/seed#seeds-in-ci).
:::

## The Values of a Test {#the-values-of-a-test}

Vitest gives each test a seed of its own. It derives this seed from the seed of the run and from the place of the test: the project, the file, and the names of the test and its suites.

The values of a test therefore do not depend on the other tests. You can run one test alone, shuffle the tests or add new ones, and with the same run seed the test still gets the same values. They change only when you rename or move the test. See [The Seed of a Test](/guide/seeded-tests/limits-and-rules#the-seed-of-a-test) for the full list.

## Forks {#forks}

A random source is a sequence of numbers, and each call reads the next ones. If you add a call in the middle of a test, every call after it gets different values, and a failure that you were looking at can go away.

A [fork](/api/random#fork) is an independent source with a label. Give one to each part of the test, and a change in one part does not touch the values of the others:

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

## Values Outside of Tests {#values-outside-of-tests}

`context.random` exists in a test, in the hooks that run for each test (`beforeEach`, `afterEach` and `aroundEach`), and in fixtures of test scope. Code that runs once for many tests has no test to take a seed from. There, [`vi.createRandom`](/api/vi#vi-createrandom) makes a random source from a label:

```ts
import { beforeAll, vi } from 'vitest'

beforeAll(async () => {
  const random = vi.createRandom('products')
  await db.products.insertMany(
    Array.from({ length: 20 }, () => ({ price: random.int(1, 500) })),
  )
})
```

The same label gives the same values in every file of the project, so 2 files that both ask for `'products'` get the same 20 prices. In a [global setup file](/config/globalsetup), use [`project.createRandom`](/api/advanced/test-project#createrandom):

```ts [global-setup.ts]
import type { TestProject } from 'vitest/node'

export default function setup({ createRandom, provide }: TestProject) {
  provide('tenantId', createRandom('tenant').uuid())
}
```

These values come from the run seed and not from the seed of a test, so they are the same for every test and for every repeat.

## Values of Other Code {#values-of-other-code}

The random source covers the values that the test makes itself. For the random values of other code, use these tools:

- Code that calls `Math.random()` or `crypto.randomUUID()`: see [Fake Random Functions](/guide/seeded-tests/fake-random).
- faker: give it a `randomizer` that reads from the random source. See [Reproducible Fake Data](/guide/recipes/reproducible-fake-data).
- Generators of fast-check: use [`random.draw`](/api/random#draw). See [Property-Based Tests with fast-check](/guide/recipes/property-based-seed). To write such generators with `random` itself, see [Property-Based Tests without a Library](/guide/recipes/random-generators).
