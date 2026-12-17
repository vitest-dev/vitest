---
title: Kept Seeds and Examples | Seeded Tests
outline: deep
---

# Kept Seeds and Examples {#kept-seeds-and-examples}

Each run gets a new seed, so the seed that found a bug today does not come back tomorrow. After you fix the bug, no test checks that it stays fixed. To change that, keep the failed input in the options of the test. Vitest then runs it on every run, before the runs with new seeds.

You do not write the option yourself. After [shrinking](/guide/seeded-tests/shrinking), the `Keep` row of the report has it, and you copy it into the test:

<<< ./snippets/queue-keep.ansi [Output]

The row shows one of 2 forms. It shows an example if the test reads each of its random values in a labeled [`span`](/api/random#span), [`many`](/api/random#many) or [`draw`](/api/random#draw) call. If not, it shows a seed.

## Examples {#examples}

An example is the input itself, in a form that you can read and edit. The [`examples`](/api/test#examples) option gives the results of `span`, `many` and `draw` calls by their labels:

::: code-group

```ts [src/queue.test.ts]
import { expect, test } from 'vitest'
import { enqueue } from './queue.js'

test('the queue keeps every job', {
  examples: [{ jobs: [501] }],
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

The example runs before the normal run, so this test runs 2 times: once with a job of 501, and once with the values of the seed. If the example fails, the `Failed` row names it: `Failed  1 of 2 runs: 1st example`.

An example follows the structure of the random calls. The values of a fork are in an object with the label of the fork. A label that the test uses more than once gets the key `$label`, with one value for each call:

```ts
import type { RandomSource } from 'vitest'
import { test } from 'vitest'

function createMessage(random: RandomSource) {
  return random.span('message', () => ({
    lost: random.bool(0.1),
    delay: random.int(1, 100),
  }))
}

test('the client sends again after a lost answer', {
  examples: [
    {
      network: {
        $message: [
          { lost: false, delay: 1 },
          { lost: true, delay: 1 },
        ],
      },
    },
  ],
}, ({ random }) => {
  const network = random.fork('network')
  const request = createMessage(network) // { lost: false, delay: 1 } in the example
  const answer = createMessage(network) // { lost: true, delay: 1 } in the example
  // ...
})
```

## Seeds {#seeds}

When the test reads a value without a label, Vitest has no name for it, and the `Keep` row shows a seed:

```ts
seeds: ['46f01f11a800ae42:AQEAAwKr1arVAoT2goEI']
```

The part before the colon is the seed that failed. The part after it is the tape. It records the random numbers of the shrunk input and, for each [`random.draw`](/api/random#draw) that Vitest shrank, which candidate it chose at each step. To replay the draw, Vitest generates the original value and follows those steps.

The [`seeds`](/api/test#seeds) option runs each entry before the other runs, in the same way as an example.

You can also keep a seed without shrinking. Copy it from the `--replay-seed` flag of the replay command:

```ts
test('the queue keeps every job', {
  seeds: ['46f01f11a800ae42'],
}, ({ random }) => {
  // ...
})
```

The test then runs the full input of the failed seed. If the entry fails, the `Failed` row names it: `Failed  1 of 2 runs: kept seed 46f01f11a800ae42`.

## An Example or a Seed {#an-example-or-a-seed}

Copy what the `Keep` row shows. The 2 forms differ in one important way:

- An **example** holds the values. It tests the same input after the code changes, and you can read it.
- A **seed** and its tape tell Vitest how to generate the values. After the code changes, the same seed and tape can give different values, so the test can take another path.

To get an example and not a seed, read each random value in a labeled [`span`](/api/random#span), [`many`](/api/random#many) or [`draw`](/api/random#draw) call.

Vitest tells you when the tape of a kept seed [does not fit the code](/guide/seeded-tests/limits-and-rules#a-tape-that-does-not-fit-the-code) of the test any more. See [Kept Examples and Seeds](/guide/seeded-tests/limits-and-rules#kept-examples-and-seeds) for the other rules.
