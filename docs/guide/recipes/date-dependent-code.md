---
title: Code That Depends on the Date | Recipes
description: "Find bugs that occur only on some dates, with a start time from the seed."
---

# Code That Depends on the Date {#code-that-depends-on-the-date}

Code that reads the date often fails only on some days: the last day of a month, February 29, or the minutes around midnight. A test with the real date finds these bugs only on those days. With a [`now` range](/guide/seeded-tests/fake-time#a-start-time-from-the-seed), each repeat of the test starts at another time.

```ts [src/invoice.js]
export function nextInvoiceDate(from = new Date()) {
  const next = new Date(from)
  next.setUTCMonth(next.getUTCMonth() + 1)
  return next
}
```

## The Test {#the-test}

```ts [src/invoice.test.ts]
import { expect, test } from 'vitest'
import { nextInvoiceDate } from './invoice.js'

test('the next invoice is in the next month', {
  repeats: 99,
  shrink: true,
  fakeTimers: {
    now: { min: new Date('2024-01-01'), max: new Date('2027-12-31') },
  },
}, () => {
  const month = new Date().getUTCMonth()
  expect(nextInvoiceDate().getUTCMonth()).toBe((month + 1) % 12)
})
```

<<< ../seeded-tests/snippets/invoice-shrunk.ansi [Output]

3 of the 100 start times fail. [Shrinking](/guide/seeded-tests/shrinking) moves the start time toward the start of the range, and `Values` shows the earliest time that fails: on January 30, the next invoice is in March, because there is no February 30.

## Keep the Date {#keep-the-date}

After the fix, add a new test with this date. A fixed `now` is easy to read:

```ts
test('the next invoice after January 30 is in February', {
  fakeTimers: { now: new Date('2024-01-30') },
}, () => {
  expect(nextInvoiceDate().getUTCMonth()).toBe(1)
})
```

Or copy the `Keep` row into the [`seeds`](/guide/seeded-tests/kept-seeds#seeds) option of the test.

See [Fake Time](/guide/seeded-tests/fake-time#a-start-time-from-the-seed) for the choice of a range, and [Limits and Rules](/guide/seeded-tests/limits-and-rules#fake-time) for time zones and concurrent tests.
