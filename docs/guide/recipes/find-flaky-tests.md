---
title: Finding Flaky Tests | Recipes
description: "Find tests that fail only in some runs, with `--repeats`."
---

# Finding Flaky Tests {#finding-flaky-tests}

A flaky test passes in most runs and fails in some. To find such tests before CI does, run every test many times:

```sh
vitest run --repeats 9
```

Each test runs 10 times. Narrow the run to a single file or a single test in the usual way:

```sh
vitest run src/session.test.ts --repeats 9
```

## A Test That Depends on State {#a-test-that-depends-on-state}

```ts [src/session.test.ts]
import { expect, test } from 'vitest'
import { login, sessions } from './session.js'

test('a user can log in', () => {
  login('alice')
  expect(sessions.size).toBeGreaterThan(0)
})
```

<<< ./snippets/flaky-session.ansi [Output]

The header names the repeats that failed. Here every run after the third fails, so the test leaves state for the next run: `login` adds a session, and nothing removes it. Reset the state in `beforeEach`, or create it in a fixture.

## A Test with Random Values {#a-test-with-random-values}

Each repeat of a test that uses [`context.random`](/guide/seeded-tests/random-values) or [fake random functions](/guide/seeded-tests/fake-random) gets other values. When a repeat fails, Vitest runs its seed one more time. The output shows if the random values are the cause:

| Output                                   | Cause                                                           |
| ---------------------------------------- | --------------------------------------------------------------- |
| A `Replay` row, and no `Reproduced` row  | The values of this seed. The replay command repeats the failure |
| `Reproduced  no, the replay passed, ...` | State, time or I/O. The same values passed in the second run    |

See [A Failure That Does Not Repeat](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat).

## Notes {#notes}

- `--repeats` does not change a test that sets [`repeats`](/api/test#repeats) itself.
- With [`retry`](/config/retry), a repeat that fails and then passes counts as passed. Run without `retry` to see every failure: `vitest run --repeats 9 --retry 0`.
