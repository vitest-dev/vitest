---
title: Seeded Data in a Shared Database | Recipes
description: "Make random rows in `beforeAll` or in a global setup file that repeat with the seed of the run."
---

# Seeded Data in a Shared Database {#seeded-data-in-a-shared-database}

Tests often share data that a `beforeAll` hook or a global setup file creates. If this data is random, a failure repeats only if the data repeats. [`vi.createRandom`](/api/vi#vi-createrandom) makes a random source from a label, and its values depend only on the [`seed`](/config/seed) of the run, the project and the label.

## Data for a File {#data-for-a-file}

```ts [src/products.test.ts]
import { beforeAll, vi } from 'vitest'

beforeAll(async () => {
  const random = vi.createRandom('products')
  await db.products.insertMany(
    Array.from({ length: 20 }, () => ({
      sku: random.uuid(),
      price: random.int(1, 500),
    })),
  )
})
```

The same label gives the same values in every file. If the files share a single database, their rows then conflict. Add the name of the suite as a second label:

```ts
beforeAll(async ({}, task) => {
  // `task.fullName` is the path of the file, for example 'src/products.test.ts'
  const random = vi.createRandom('products', task.fullName)
  // ...
})
```

::: warning
Do not use `import.meta.filename` as a label. It is an absolute path, so the values change from one machine to another.
:::

## Data for the Whole Run {#data-for-the-whole-run}

A [global setup file](/config/globalsetup) has no `vi`. Use [`createRandom`](/api/advanced/test-project#createrandom) of the project, and give the values to the tests with `provide`:

```ts [global-setup.ts]
import type { TestProject } from 'vitest/node'

export default async function setup({ createRandom, provide }: TestProject) {
  const random = createRandom('tenants')
  const tenantIds = [random.uuid(), random.uuid()]
  await db.tenants.insertMany(tenantIds.map(id => ({ id })))
  provide('tenantIds', tenantIds)
}

declare module 'vitest' {
  export interface ProvidedContext {
    tenantIds: string[]
  }
}
```

```ts [src/tenants.test.ts]
import { expect, inject, test } from 'vitest'

test('a tenant has no orders at the start', async () => {
  const [tenantId] = inject('tenantIds')
  expect(await db.orders.count({ tenantId })).toBe(0)
})
```

Always pass the values with `provide`. The project name is a part of the seed, so `vi.createRandom('tenants')` in a test of a named [project](/guide/projects) can give other values than the global setup of the root config.

## A Database That Keeps Its Data {#a-database-that-keeps-its-data}

With a fixed seed, each run makes the same rows. If the database keeps its data between runs, the second run fails on a unique key. Remove the rows in `afterAll`, or leave the seed random, which is the default.
