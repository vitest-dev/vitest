---
title: Debugging a Failed Seed | Seeded Tests
outline: deep
---

# Debugging a Failed Seed {#debugging-a-failed-seed}

A failed seed is a failed test with an input that you did not choose. You debug it like any other failure, with one more step at the start: find out what the input was. This page follows one failure from the report to its cause.

```ts [src/queue.test.ts]
import { expect, test } from 'vitest'
import { enqueue } from './queue.js'

test('the queue keeps every job', { repeats: 99 }, ({ random }) => {
  const jobs = random.many('jobs', () => random.int(0, 1000))
  expect(enqueue(jobs)).toEqual(jobs)
})
```

The [report](/guide/seeded-tests/failed-seeds) says that 71 of the 100 runs failed, and shows the error of one of them: `expected [ 63 ] to deeply equal [ 575, 63 ]`.

## 1. Replay the Seed {#replay-the-seed}

Run the command from the `Replay` row of the report. It runs only this test, and only once, with the seed that failed:

```sh
vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 46f01f11a800ae42
```

Run it on the commit of the failed run. A seed gives the same input only for the same code: if the test reads its random values in another order, the same seed leads to a different input.

All the steps below use this single run. Without the replay command, a log line would print 100 times and a breakpoint would stop in each of the 100 runs.

::: tip
In the [Vitest UI and the HTML report](/guide/ui#seeds), a button next to the error copies the replay command. For a failure in CI, see [A CI Failure on a Local Machine](/guide/recipes/replay-ci-failure).
:::

## 2. Look at the Input {#look-at-the-input}

Print the random values, and any state that you want to see:

```ts
const jobs = random.many('jobs', () => random.int(0, 1000))
console.log('jobs', jobs) // [!code ++]
expect(enqueue(jobs)).toEqual(jobs)
```

The replay prints the log of its one run:

```
stdout | src/queue.test.ts > the queue keeps every job
jobs [ 575, 63 ]
```

The input has 2 jobs, and the queue returned only the second one. The job that it lost is the large one.

## 3. Stop in a Debugger {#stop-in-a-debugger}

The replay command works with every way to [debug a test](/guide/debugging). In VS Code, open a JavaScript Debug Terminal, set a breakpoint and run the command there. For other tools, add the flags of the Node.js inspector:

```sh
vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 46f01f11a800ae42 --inspect-brk --no-file-parallelism
```

The debugger stops in the run with the failed seed, so each variable has the value that it had in the failed run.

## 4. Shrink the Input {#shrink-the-input}

A random input has parts that the failure does not need. Add `--shrink` to the replay command. Vitest then [shrinks](/guide/seeded-tests/shrinking) the input to a simpler input that fails in the same way:

```sh
vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 46f01f11a800ae42 --shrink
```

<<< ./snippets/queue-keep.ansi [Output]

The smallest input that fails is a single job with a size of 501. This gives a guess about the cause: `enqueue` loses every job above 500.

## 5. Change the Input by Hand {#change-the-input-by-hand}

The `Keep` row is a test option that runs this input, and you can edit it. To check a guess about the cause, add the option to the test with a second example:

```ts
test('the queue keeps every job', {
  repeats: 99,
  examples: [{ jobs: [500] }, { jobs: [501] }], // [!code ++]
}, ({ random }) => {
  // ...
})
```

The example with 500 passes, and the report names the one that fails: `Failed  1 of 102 runs: 2nd example`. The queue keeps a job of 500 and loses a job of 501, which leads to the limit in `enqueue`:

```js [src/queue.js]
export function enqueue(jobs) {
  return jobs.filter(size => size <= 500)
}
```

After the fix, leave the example in the test. It [runs on every run](/guide/seeded-tests/kept-seeds) and keeps the bug from coming back.

## A Failure That Does Not Repeat {#a-failure-that-does-not-repeat}

Sometimes the replay passes. The seed is then not the only cause of the failure: something that the seed does not control was different in the 2 runs.

Vitest checks this for you. When a seed of a test with [`repeats`](/api/test#repeats) or [`seeds`](/api/test#seeds) fails, Vitest runs the seed a second time and compares the two runs. If the second run does not fail in the same way, the report has a `Reproduced` row:

::: code-group

```ts [src/rates.test.ts]
import { expect, test } from 'vitest'
import { convert } from './rates.js'

test('a converted price is lower', { repeats: 9 }, ({ random }) => {
  const cents = random.int(100, 10_000)
  const currency = random.pick(['EUR', 'GBP'])
  expect(convert(cents, currency)).toBeLessThan(cents)
})
```

```js [src/rates.js]
let rates

export function convert(cents, currency) {
  // the first call starts to load the rates, and converts with a rate of 1
  const rate = rates?.[currency] ?? 1
  rates ??= { EUR: 0.92, GBP: 0.79 }
  return Math.round(cents * rate)
}
```

:::

<<< ./snippets/not-reproduced.ansi [Output]

The lines below `Reproduced` say what was different, and where to look:

| Line                                                           | Meaning                                                                                             |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `the failed run and the replay read the same random values`    | The random values are not the cause. Look for state of an earlier run, real time or I/O             |
| `the failed run and the replay made other random calls on ...` | The 2 runs took different paths. Vitest runs the seed a third time, and compares it with the replay |
| `the replay and a second replay made the same 3 random calls`  | Only the failed run was different, for example because a cache was empty                            |
| `the replay and a second replay differ at random call 1:`      | Each run takes a different path. The next 2 lines show the call of each run, with its place in code |

Here the 2 runs read the same random values, so the values are not the cause. `convert` loads its rates on the first call and returns a wrong result only then. The first run left state behind, and the second run saw it.

These are the usual causes, with the way to remove each of them:

- **State that one run leaves for the next**, for example a module variable, a cache, or rows in a database. Reset it in `beforeEach`, or create it in a fixture of test scope.
- **Random values that do not come from the seed.** Use [`context.random`](/guide/seeded-tests/random-values), or [fake random functions](/guide/seeded-tests/fake-random) for code that calls `Math.random()`.
- **Real time.** Use [`fakeTimers`](/guide/seeded-tests/fake-time) with a `now` range or a fixed `now`.
- **Real I/O.** A database, a file or a socket answers with other data or in another order. See [Keep I/O in Memory](/guide/seeded-tests/simulation-tests#keep-io-in-memory).

[Limits and Rules](/guide/seeded-tests/limits-and-rules#the-second-run-of-a-failed-seed) says when Vitest makes the second run.

## The Order of Events in a Simulation {#the-order-of-events-in-a-simulation}

In a [simulation test](/guide/seeded-tests/simulation-tests), the input is a sequence of events, and the first question is what happened in which order. With [fake timers](/guide/seeded-tests/fake-time), `performance.now()` returns the milliseconds of the fake clock since it started. Put it in front of each log line, here in the [simulated network](/guide/recipes/simulation-setup#the-simulated-network) of A Full Simulation Setup:

```ts [test/simulated-network.ts]
send(deliver: () => void): void {
  const { lost, delay } = this.random.span('message', () => ({
    lost: this.random.bool(0.1),
    delay: this.random.int(1, 100),
  }))
  expect.sometimes(lost, 'a lost message')
  console.log(`${performance.now()}ms`, lost ? 'lost' : `arrives in ${delay}ms`) // [!code ++]
  if (!lost) {
    setTimeout(deliver, delay)
  }
}
```

The replay of the shrunk input of [A Full Simulation Setup](/guide/recipes/simulation-setup) then logs these lines:

```
0ms arrives in 1ms
1ms arrives in 1ms
2ms arrives in 1ms
3ms arrives in 1ms
4ms arrives in 1ms
5ms lost
204ms arrives in 1ms
205ms arrives in 1ms
```

The network loses a message at 5 ms. The client waits for its timeout of 200 ms, and sends its message again at 204 ms. The times come from the fake clock, so they are the same in every replay, and you can compare the logs of 2 runs line by line.
