---
title: Property-Based Tests with fast-check | Recipes
description: "Use fast-check generators with `random.draw`, so that the Vitest seed repeats a failure and shrinking uses the shrinker of fast-check."
---

# Property-Based Tests with fast-check

[fast-check](https://fast-check.dev/) has generators for many kinds of data, and each generator has its own shrinker. With [`random.draw`](/api/random#draw), a test gets its values from these generators, and Vitest controls the runs:

- The [seed](/config/seed) of the run decides the values.
- [`repeats`](/guide/seeded-tests/many-seeds) sets the count of inputs.
- A failure prints a [replay command](/guide/seeded-tests/failed-seeds#replay-a-seed).
- [Shrinking](/guide/seeded-tests/shrinking) uses the shrinker of fast-check, and the `Keep` row shows the shrunk value as an [example](/guide/seeded-tests/kept-seeds#examples).

To write generators with `context.random` and plain functions instead, see [Property-Based Tests without a Library](/guide/recipes/random-generators).

## The Adapter

An adapter tells `random.draw` how to make and how to shrink a value of fast-check. Install `pure-rand` next to `fast-check`, because the adapter uses a generator of `pure-rand`, and fast-check does not export one:

```sh
npm install -D fast-check pure-rand
```

Then register the adapter in a [setup file](/config/setupfiles):

::: code-group

```ts [test/fast-check.ts]
import fc from 'fast-check'
import { xoroshiro128plus } from 'pure-rand/generator/xoroshiro128plus'
import { vi } from 'vitest'

vi.addRandomAdapter({
  label: 'fast-check',
  test: (value): value is fc.Arbitrary<unknown> => value instanceof fc.Arbitrary,
  generate: (arbitrary, random) => {
    // fast-check prefers small values more in its first runs, so the run comes from the seed too
    const run = random.int(0, 99)
    const generated = arbitrary.generate(
      new fc.Random(xoroshiro128plus(random.uint32())),
      2 + Math.floor(Math.log10(run + 1)),
    )
    return { value: generated.value, context: generated }
  },
  shrink: (arbitrary, _value, generated) =>
    arbitrary
      .shrink(generated.value_, generated.context)
      .map(value => ({ value: value.value, context: value })),
})

declare module 'vitest' {
  interface RandomDrawable<T> {
    fastCheck: fc.Arbitrary<T>
  }
}
```

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['./test/fast-check.ts'],
  },
})
```

:::

The adapter calls 2 methods of `random`: `random.int(0, 99)` for the run, and `random.uint32()` for the seed of the fast-check generator. Shrinking does not change their results, because the adapter has `shrink`. fast-check makes the value with its own generator, so the values that a test reads after `draw` returns, for example the items of `fc.infiniteStream`, also come from the seed of the test.

## The Test

::: code-group

```ts [src/refund.test.ts]
import fc from 'fast-check'
import { expect, test } from 'vitest'
import { refund } from './refund.js'

test('every refund is paid', { repeats: 99, shrink: true }, ({ random }) => {
  const amounts = random.draw('amounts', fc.array(fc.integer({ min: -100, max: 100 })))
  expect(refund(amounts)).toEqual(amounts)
})
```

```js [src/refund.js]
// a refund above 3 needs a manager, so the automatic refunds skip it
export function refund(amounts) {
  return amounts.filter(amount => amount >= -3)
}
```

:::

- The test runs 100 times, each time with different amounts. Each run is a full run of the test, so its hooks and fixtures run for each input.
- The body is a normal test. It can use fixtures, the test context, and other values of `random`.
- The shrinker of fast-check finds the smallest amounts that fail, and the `Keep` row shows them: `examples: [{ amounts: [-4] }]`. Copy the row into the test options to [keep the failure as a regression test](/guide/recipes/failure-regression-test).

If `refund` changes the array in place, pass it a copy: `expect(refund([...amounts])).toEqual(amounts)`. Both Vitest and `fc.assert` can reuse `amounts` during shrinking.

## A Test with `fc.assert`

A test that calls `fc.assert` keeps the loop and the shrinker of fast-check. Give it a seed from [`context.random`](/guide/seeded-tests/random-values), so that the seed of the Vitest run repeats a failure:

::: code-group

```ts [src/refund.test.ts]
import fc from 'fast-check'
import { expect, test } from 'vitest'
import { refund } from './refund.js'

test('every refund is paid', ({ random }) => {
  fc.assert(
    fc.property(fc.array(fc.integer({ min: -100, max: 100 })), (amounts) => {
      expect(refund(amounts)).toEqual(amounts)
    }),
    { seed: random.fork('fast-check').uint32() | 0 },
  )
})
```

```js [src/refund.js]
// a refund above 3 needs a manager, so the automatic refunds skip it
export function refund(amounts) {
  return amounts.filter(amount => amount >= -3)
}
```

:::

`| 0` makes the 32-bit signed integer that fast-check expects.

When the property fails, fast-check prints its counterexample in the error, and Vitest adds the `Replay` row below it. The replay command gives fast-check the same seed, so it finds the same counterexample.

- fast-check runs the property 100 times in a single run of the test. Do not add [`repeats`](/api/test#repeats) to this test, because the 2 loops multiply. Set `numRuns` of fast-check instead.
- Hooks and fixtures run once for all 100 inputs.
- Vitest cannot shrink these values. fast-check shrinks them itself and prints the counterexample.
