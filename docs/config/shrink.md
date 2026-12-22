---
title: shrink | Config
outline: deep
---

# shrink <CRoot /> <Version>5.2.0</Version> {#shrink}

- **Type:** `boolean | number`
- **Default:** `false`
- **CLI:** `--shrink [time]`, `--no-shrink`

If a test fails with its [`context.random`](/api/random) or [`vi.useFakeRandom`](/api/vi#vi-usefakerandom) values, Vitest can shrink the input: it runs the test again with fewer and simpler random values, and shows a simpler input that fails in the same way. See [Shrinking](/guide/seeded-tests/shrinking).

Shrinking is off by default. It runs a failed test many times, with its hooks and fixtures. `true` turns it on with a time limit of 10 seconds for each failed test. A number is the time limit in milliseconds:

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    shrink: true,
  },
})
```

A tag can turn shrinking on for a group of tests, for example for simulation tests:

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    tags: [{ name: 'simulation', shrink: true }],
  },
})
```

The [test option](/api/test#shrink) turns shrinking on or off for a single test or a `describe`. If the config turns shrinking on, you can override it:

```ts
test('saves the order', { shrink: false }, async ({ random }) => {
  // ...
})
```

To shrink a single failure, add `--shrink` to its replay command:

```sh
vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 4b22ec81796e2c5c --shrink
```

The first of these options decides if Vitest shrinks, and with which time limit:

1. `false` in the test option: no shrinking for this test.
2. `--no-shrink` or `--shrink <time>` in the CLI. `--shrink` without a time turns shrinking on, and a number in the test option still sets the time limit.
3. `true` or a number in the test option, from the test, its `describe` or a tag. `true` keeps the time limit of the config, or 10 seconds.
4. The `shrink` config option.

## When Vitest Shrinks

If shrinking is on, Vitest shrinks a failed test that read values from its seed, if the test fails again in the same way and did not time out.

These values come from the seed of the test:

- the values of [`context.random`](/api/random),
- the start time of a [`now` range](/api/test#faketimers),
- the fake values of [`vi.useFakeRandom`](/api/vi#vi-usefakerandom) and [`fakeRandom`](/config/fakerandom), only in a test with [`repeats`](/api/test#repeats) or [`seeds`](/api/test#seeds).

Without `repeats` or `seeds`, a failed test that reads only fake values runs once, and the output shows only its replay command. To shrink its fake values, add its seed to `seeds`.

Before shrinking, Vitest runs the failed seed one more time to check that the failure [reproduces](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat). A test with `repeats` or `seeds` gets this run also when shrinking is off, but not after a timeout. With [`--replay-seed`](/guide/cli#replay-seed), shrinking starts after the first run. With [`retry`](/api/test#retry), the retries do this check. Vitest does not shrink a timeout, because each shrinking run could take the full timeout. Vitest shrinks only one of the seeds that fail at the same place.
