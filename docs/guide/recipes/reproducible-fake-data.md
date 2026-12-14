---
title: Reproducible Fake Data | Recipes
description: "Make faker data from the seed of the test, so that a failure repeats and shrinking can simplify it."
---

# Reproducible Fake Data {#reproducible-fake-data}

[faker](https://fakerjs.dev/) makes realistic names, emails, addresses and more. If faker reads its random numbers from [`context.random`](/guide/seeded-tests/random-values), a run with the same [`seed`](/config/seed) makes the same data, and [shrinking](/guide/seeded-tests/shrinking) can make the data simpler.

## A faker Fixture {#a-faker-fixture}

Make a new `Faker` instance for each test in a [fixture](/guide/test-context#extend-test-context), and give it a `randomizer` that reads from the random source:

```ts [test/faker.ts]
import type { RandomSource } from 'vitest'
import { base, en, Faker } from '@faker-js/faker'
import { test as baseTest } from 'vitest'

export function createFaker(random: RandomSource) {
  return new Faker({
    locale: [en, base],
    randomizer: {
      next: () => random.float(),
      seed: () => {}, // the random source already has a seed
    },
  })
}

export const test = baseTest.extend('faker', ({ random }) => createFaker(random.fork('faker')))
```

Put each value in a [`span`](/api/random#span), so that the output shows the value and not the numbers:

```ts [src/display-name.test.ts]
import { expect } from 'vitest'
import { test } from '../test/faker.js'

test('a display name has at most 20 characters', { repeats: 49, shrink: true }, ({ faker, random }) => {
  const name = random.span('name', () => faker.person.fullName())
  expect(name.length).toBeLessThanOrEqual(20)
})
```

When a name is too long, shrinking makes it shorter, and the `Keep` row in the summary shows a name of 21 characters as an example:

```sh
       Keep  examples: [{ name: 'Aaliyah Abbott-Abbott' }]
```

::: warning
Do not change the shared `faker` export of the package. [Concurrent](/api/test#test-concurrent) tests use the same instance, so its values depend on the order of the calls.
:::

## Do Not Give faker Only a Seed {#do-not-give-faker-only-a-seed}

faker also accepts a numeric seed in place of a `randomizer`:

```ts
// shrinking cannot simplify these values
new Faker({ locale: [en, base], seed: random.fork('faker').uint32() })
```

With a seed, faker makes its values with its own generator. A run with the same seed still makes the same data, but shrinking can change only the seed, and a different seed gives a different name that is not simpler. In the test above, shrinking stops at a name such as `'Mrs. Leonora Balistreri'`, and the `Keep` row keeps a seed and not an example:

```sh
       Keep  examples: [{ name: 'Aaliyah Abbott-Abbott' }] # [!code --]
       Keep  seeds: ['3383e0359994b954:AQEBBWZha2VyAQGzsQI'] # [!code ++]
```

## Data Outside of Tests {#data-outside-of-tests}

In a `beforeAll` hook or a setup file, make the instance from [`vi.createRandom`](/api/vi#vi-createrandom):

```ts
import { beforeAll, vi } from 'vitest'
import { createFaker } from '../test/faker.js'

let products: string[]

beforeAll(() => {
  const faker = createFaker(vi.createRandom('products'))
  products = Array.from({ length: 20 }, () => faker.commerce.productName())
})
```

A run with the same seed makes the same products. These values come from the run seed and not from the seed of a test, so shrinking does not change them.
