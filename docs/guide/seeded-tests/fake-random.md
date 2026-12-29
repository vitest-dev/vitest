---
title: Fake Random Functions | Seeded Tests
outline: deep
---

# Fake Random Functions {#fake-random-functions}

[`context.random`](/guide/seeded-tests/random-values) covers the values that a test makes. The code under test often makes values of its own: it calls `Math.random()` for a shuffle or `crypto.randomUUID()` for an ID, and so do its libraries. The seed does not control these calls, so a failure that depends on them does not repeat.

The [`fakeRandom`](/api/test#fakerandom) test option replaces these functions while the test runs. Their values then come from the seed of the test:

```ts{4} [src/cards.js]
export function shuffleDeck() {
  const deck = Array.from({ length: 52 }, (_, card) => card)
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[deck[i], deck[j]] = [deck[j], deck[i]]
  }
  return deck
}
```

```ts [src/cards.test.ts]
import { expect, test } from 'vitest'
import { shuffleDeck } from './cards.js'

test('a shuffled deck has every card', { repeats: 20, fakeRandom: true }, () => {
  expect(new Set(shuffleDeck()).size).toBe(52)
})
```

`shuffleDeck` did not change, and it does not know about the test. A run with the same seed now shuffles the deck in the same way, and each [repeat](/guide/seeded-tests/many-seeds) gets a different order.

## Replaced Functions {#replaced-functions}

| Where                   | Functions                                                                |
| ----------------------- | ------------------------------------------------------------------------ |
| All environments        | `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`             |
| `node:crypto` (Node.js) | `randomBytes`, `randomFill`, `randomFillSync`, `randomInt`, `randomUUID` |

Named imports such as `import { randomUUID } from 'node:crypto'` also get the fake functions.

## In Code Without a Test {#in-code-without-a-test}

The test option covers the test, its `beforeEach`, `afterEach` and `aroundEach` hooks, and its fixtures. Code that runs outside of a test, such as a `beforeAll` hook, has no option to set. Call [`vi.useFakeRandom()`](/api/vi#vi-usefakerandom) there, and [`vi.useRealRandom()`](/api/vi#vi-userealrandom) when the code is done:

```ts
import { afterAll, beforeAll, vi } from 'vitest'
import { shuffleDeck } from './cards.js'

let deck: number[]

beforeAll(() => {
  vi.useFakeRandom()
  // `Math.random()` in `shuffleDeck` returns the same values in a run with the same seed
  deck = shuffleDeck()
  vi.useRealRandom()
})
```

## In the Whole Project {#in-the-whole-project}

Some libraries keep a reference to a random function when they load. For example, lodash keeps `Math.random`, and `uuid` keeps `randomUUID` of `node:crypto`. A fake that starts after the library loaded cannot change this reference, so the library continues to call the real function.

[`fakeRandom.enableGlobally`](/config/fakerandom#fakerandom-enableglobally) solves this. It replaces the functions before Vitest imports the setup files and the test file, so every library gets the fake functions:

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    fakeRandom: {
      enableGlobally: true,
    },
  },
})
```

To run one test with the real functions, set `fakeRandom: false` on the test.

The fake functions cannot make every value repeatable, and they have rules of their own in [concurrent tests](/guide/seeded-tests/limits-and-rules#concurrent-tests). See [Limits and Rules](/guide/seeded-tests/limits-and-rules#fake-random-functions).
