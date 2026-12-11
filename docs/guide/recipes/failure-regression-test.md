---
title: A Failure as a Regression Test | Recipes
description: "Keep the input of a failed seed in the test, so that every run checks it."
---

# A Failure as a Regression Test {#a-failure-as-a-regression-test}

A seeded test found a bug, and you fixed it. The next run gets a new seed, so nothing checks that the bug stays fixed. Keep the input of the failure in the test.

## 1. Get a Small Input {#get-a-small-input}

Run the failed test with [shrinking](/guide/seeded-tests/shrinking) on. The `Keep` row of the report then has a simpler input that fails in the same way:

```sh
vitest run src/queue.test.ts --shrink
```

<<< ../seeded-tests/snippets/queue-keep.ansi [Output]

## 2. Copy the `Keep` Row into the Test {#copy-the-keep-row-into-the-test}

::: code-group

```ts [src/queue.test.ts]
import { expect, test } from 'vitest'
import { enqueue } from './queue.js'

test('the queue keeps every job', {
  repeats: 99,
  examples: [{ jobs: [501] }], // [!code ++]
}, ({ random }) => {
  const jobs = random.many('jobs', () => random.int(0, 1000))
  expect(enqueue(jobs)).toEqual(jobs)
})
```

```js [src/queue.js]
export function enqueue(jobs) {
  return jobs.filter(size => size <= 500)
}
```

:::

The example runs first on every run, before the 100 runs with new seeds.

## 3. Fix the Bug {#fix-the-bug}

The example fails until the fix is correct, and the report names it in the `Failed` row: `Failed  1 of 101 runs: 1st example`.

## If `Keep` Shows a Seed {#if-keep-shows-a-seed}

`Keep` shows an example only if the test reads all of its random values in labeled [`span`](/api/random#span), [`many`](/api/random#many) and [`draw`](/api/random#draw) calls. Else it shows the seed with the tape of the shrunk input. Copy it in the same way:

```ts
test('the next invoice is in the next month', {
  repeats: 99,
  seeds: ['32105e4d13033d4e:AQECDnZpdGVzdDpnbG9iYWxzDHZpdGVzdDpjbG9jawgGAAAAAAD0ve_7Dg'], // [!code ++]
  fakeTimers: {
    now: { min: new Date('2024-01-01'), max: new Date('2027-12-31') },
  },
}, () => {
  // ...
})
```

A seed depends on the code. If the summary shows a [`Tapes` row](/guide/seeded-tests/limits-and-rules#a-tape-that-does-not-fit-the-code) after a later change, the entry does not test the original input. Update it or remove it.
