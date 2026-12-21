---
title: Seeded Tests | Guide
outline: deep
---

# Seeded Tests <Version>5.2.0</Version> {#seeded-tests}

A test with a fixed input checks the one case that you thought of. A seeded test makes its input from a seed, so each run checks a case that you did not write. When one of these cases fails, Vitest prints a command that runs the same values again, and you can debug the failure like a test with a fixed input.

```ts [src/words.test.ts]
import { expect, test } from 'vitest'

test('split undoes join', { repeats: 99 }, ({ random }) => {
  const words = random.many('words', () =>
    random.pick(['red', 'green', 'blue']),
  )
  expect(words.join(',').split(',')).toEqual(words)
})
```

This test makes a random list of words 100 times, and expects `split` to undo `join`. It fails for the empty list, because `''.split(',')` returns `['']`. The report of the failure ends with the seed details:

<<< ./snippets/words-failed.ansi [Output]

## What a Seed Controls {#what-a-seed-controls}

Vitest derives every random decision of a run from one value, the [`seed`](/config/seed) option. If you do not set it, each run gets a new seed. A seed can control 4 sources of randomness:

| Source                                    | How to use it                                                    |
| ----------------------------------------- | ---------------------------------------------------------------- |
| Random values that the test makes         | [`context.random`](/guide/seeded-tests/random-values)            |
| `Math.random()` and `crypto` in your code | [`fakeRandom`](/guide/seeded-tests/fake-random)                  |
| The start time of `Date` and timers       | [`fakeTimers`](/guide/seeded-tests/fake-time) with a `now` range |
| The order of shuffled files and tests     | [`sequence.shuffle`](/config/sequence#sequence-shuffle)          |

## Three Ways to Use a Seed {#three-ways-to-use-a-seed}

The features build on each other, and each step is useful without the next one:

1. **Random inputs.** Replace a fixed input with a value from [`context.random`](/guide/seeded-tests/random-values). The test then checks different values on every run, and a failure repeats with its seed. [What to Assert](/guide/seeded-tests/random-values#what-to-assert) shows how to write an assertion for an input that you do not know.
2. **Many seeds.** Add [`repeats`](/guide/seeded-tests/many-seeds) to try many seeds in one run. When a seed fails, you can [replay and debug](/guide/seeded-tests/debugging) it, let Vitest [shrink](/guide/seeded-tests/shrinking) it to a small input, and [keep](/guide/seeded-tests/kept-seeds) that input in the test.
3. **Simulation.** Let the seed decide every random part of a system: the data, the time, and the faults of the network or the disk. This is deterministic simulation testing. See [Simulation Tests](/guide/seeded-tests/simulation-tests).

## Pages {#pages}

Write a seeded test:

- [Random Values](/guide/seeded-tests/random-values): `context.random`, what to assert, inputs that a test cannot use, the seed of the run.
- [Fake Random Functions](/guide/seeded-tests/fake-random): `Math.random()` and `crypto` from the seed.
- [Fake Time](/guide/seeded-tests/fake-time): a fake clock for each test, with a start time from the seed.
- [Many Seeds](/guide/seeded-tests/many-seeds): `repeats`, tags, `expect.sometimes`.
- [Simulation Tests](/guide/seeded-tests/simulation-tests): how to write code that a seed can control.

Work with a failure:

- [Failed Seeds](/guide/seeded-tests/failed-seeds): the report of a failure, the replay command, seeds in reports.
- [Debugging a Failed Seed](/guide/seeded-tests/debugging): from the replay command to the cause.
- [Shrinking](/guide/seeded-tests/shrinking): Vitest looks for a simpler input that fails in the same way.
- [Kept Seeds and Examples](/guide/seeded-tests/kept-seeds): inputs that run on every run.

Look something up:

- [Limits and Rules](/guide/seeded-tests/limits-and-rules): what a seed does not control, and the exact rules for cases that most tests never reach.
- [Glossary and FAQ](/guide/seeded-tests/glossary): the terms of this guide, and short answers.
