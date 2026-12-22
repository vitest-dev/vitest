---
title: Shrinking | Seeded Tests
outline: deep
---

# Shrinking {#shrinking}

A random input that fails is almost never the simplest input that fails. The seed gives you a list of jobs with large numbers, and the bug needs only a single job of a certain size. To find that out by hand, you remove a value, run the test again, and repeat this many times.

Vitest can do this work for you. Shrinking looks for a simpler input that fails in the same way, and Vitest reports it in place of the original input. Shrinking is off by default, because it runs the test many times.

Most property-based testing tools also call this process shrinking. Fuzzers, such as Go fuzzing and libFuzzer, call it _minimization_ or _reduction_.

## Turn Shrinking On {#turn-shrinking-on}

Turn it on at the level that fits your work: for every test, for the tests with a tag, for one test, or only for the one failure that you debug.

::: code-group
```ts [config]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    shrink: true,
  },
})
```

```ts [tag]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    tags: [{ name: 'simulation', shrink: true }],
  },
})
```

```ts [test]
test('the queue keeps every job', { shrink: true }, ({ random }) => {
  // ...
})
```

```sh [CLI]
# add the flag to the replay command of a single failure
vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 46f01f11a800ae42 --shrink
```
:::

Shrinking has a time limit of 10 seconds for each failed test, and Vitest reports the simplest input that it found in that time. A number sets another limit in milliseconds, for example `shrink: 30_000`. See [`shrink`](/config/shrink) for the order in which these options apply.

## Read the Output {#read-the-output}

::: code-group

```ts [src/queue.test.ts]
import { expect, test } from 'vitest'
import { enqueue } from './queue.js'

test('the queue keeps every job', ({ random }) => {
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

<<< ./snippets/queue-shrunk.ansi [Output]

The error at the top now comes from the shrunk input, and it is easier to read than the original error: the queue loses a single job of 501. The rows below the code frame describe the result of shrinking:

| Row        | Meaning                                                                                                                |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `Original` | The error before shrinking, if it differs from the error at the top                                                    |
| `Shrunk`   | The size of the shrunk input, and how long shrinking took                                                              |
| `Values`   | The random values of the shrunk input, in the order of the calls                                                       |
| `Keep`     | The test option that runs the shrunk input on every run. See [Kept Seeds and Examples](/guide/seeded-tests/kept-seeds) |
| `Replay`   | A command that runs the shrunk input once                                                                              |

How Vitest shows the shrunk input depends on the labels of the test. If each random value has a label, as `jobs` has here, `Keep` shows the input as an [example](/guide/seeded-tests/kept-seeds#examples) that you can read, and there is no `Values` row. A value without a label is in the `Values` row with the place of its call, and `Keep` then shows a seed. The test of [Fake Time](/guide/seeded-tests/fake-time#a-start-time-from-the-seed) reads no random values itself, so its only value is the start time of the clock:

```
Values  fakeTimers.now → 2024-01-30T00:00:00.000Z
```

## Help Shrinking {#help-shrinking}

Shrinking removes random numbers of the test and moves the other numbers toward 0. It keeps each change after which the test still fails with the same type of error at the same line. Numbers nearer to 0 give simpler values: `int` and `float` move toward 0, `bool` becomes `false`, and `pick` moves toward the first item.

How well this works depends on how the test reads its values. 3 methods of the [Random API](/api/random) tell shrinking about the structure of the input.

Use [`many`](/api/random#many) for an array of random length. Shrinking can then remove any item, and not only the last ones:

```ts
// shrinking can remove any job
const jobs = random.many('jobs', () => random.int(1, 1000))

// shrinking can remove only the last jobs
const length = random.int(0, 10)
const jobs = Array.from({ length }, () => random.int(1, 1000))
```

Use [`span`](/api/random#span) for one value that several calls make. Shrinking then removes or simplifies the value as a whole:

```ts
const user = random.span('user', () => ({
  name: random.pick(['Alice', 'Bob', 'Carol']),
  age: random.int(18, 99),
}))
```

Use [`draw`](/api/random#draw) for a value from a generator of another library, for example fast-check. Shrinking then uses the shrinker of that library for the value:

```ts
const amounts = random.draw('amounts', fc.array(fc.integer({ min: -100, max: 100 })))
```

If a simpler array still causes the same failure, Vitest can pass it directly to fast-check for the next step. This avoids rebuilding the array from the seed on every run. To check the result, Vitest runs the test once more from the seed and [tape](/guide/seeded-tests/kept-seeds#seeds).

The labels of these 3 methods also make the output readable, because the `Keep` row can then show an example.

## Tests with Side Effects {#tests-with-side-effects}

Shrinking runs the test again and again, with its hooks and fixtures, and it expects that the same input always gives the same result. A test that writes to a database, to files or to a service breaks this rule if one run sees what the run before it left behind. Give each run the same start state:

- Wrap the test in a database transaction with [`aroundEach`](/api/hooks#aroundeach), and roll it back after the test.
- Give each run a new temporary directory from a test fixture.
- Replace a real service with a fake.

If you cannot control this state, turn shrinking off for the test:

```ts
test('saves the order', { shrink: false }, async ({ random }) => {
  // ...
})
```

[Limits and Rules](/guide/seeded-tests/limits-and-rules#shrinking) lists the failures that Vitest does not shrink, and the values that shrinking cannot change.
