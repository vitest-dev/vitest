---
title: Fake Time | Seeded Tests
outline: deep
---

# Fake Time {#fake-time}

Code that reads the clock gives a different result at a different time. A test of such code can pass on every day of the year and fail on February 29, or pass on your machine and fail in a CI job that starts at midnight. The [`fakeTimers`](/api/test#faketimers) test option gives each run of the test a [fake clock](/guide/mocking/timers) of its own, so the time is a part of the test and not of the day on which it runs:

::: code-group

```ts [src/debounce.test.ts]
import { expect, test, vi } from 'vitest'
import { debounce } from './debounce.js'

test('a debounced search runs once', { fakeTimers: true }, () => {
  const search = vi.fn()
  const debounced = debounce(search, 300)
  debounced()
  debounced()
  vi.advanceTimersByTime(300)
  expect(search).toHaveBeenCalledTimes(1)
})
```

```js [src/debounce.js]
export function debounce(fn, delay) {
  let timer
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), delay)
  }
}
```

:::

Vitest starts the clock before the hooks and fixtures of the test, and restores the real timers after them. The test needs no call to `vi.useFakeTimers()` and no cleanup.

## A Start Time from the Seed {#a-start-time-from-the-seed}

A fixed start time checks one date. With a `now` range, the seed of the test picks the start time from the range, and each [repeat](/guide/seeded-tests/many-seeds) tests another date:

::: code-group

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

```js [src/invoice.js]
export function nextInvoiceDate() {
  const date = new Date()
  date.setUTCMonth(date.getUTCMonth() + 1)
  return date
}
```

:::

100 start times are enough to find a date that fails:

<<< ./snippets/invoice-shrunk.ansi [Output]

With [shrinking](/guide/seeded-tests/shrinking) on, the `Values` row shows the earliest start time in the range that fails. `nextInvoiceDate` adds 1 to the month, and there is no February 30, so the date moves to March. The replay command of the report starts the clock at the failed time, on whatever day you run it.

Use a range that agrees with the dates in your test data. Vitest picks the first and the last day of a month, midnight, and the last millisecond of a day more often than other times.

Without a `now` option, the clock starts at the real time. Set `now` when the result of the test depends on the date.

## Async Code {#async-code}

A fake clock stands still until the test moves it. This is a problem for code that waits for a timer inside a promise: the test waits for the promise, the promise waits for the timer, and nothing moves the clock.

With `tickMode: 'nextTimerAsync'`, the clock goes to the next timer by itself each time the test waits:

:::code-group
```ts [src/retry.test.ts]
import { expect, test, vi } from 'vitest'
import { retry } from './retry.js'

test('waits 1 second before the next attempt', {
  fakeTimers: { tickMode: 'nextTimerAsync' },
}, async () => {
  const save = vi.fn()
    .mockRejectedValueOnce(new Error('busy'))
    .mockResolvedValue('saved')

  const result = await retry(save, { delay: 1000 })

  expect(result).toBe('saved')
  expect(save).toHaveBeenCalledTimes(2)
})
```

```js [src/retry.js]
export async function retry(fn, { delay }) {
  for (;;) {
    try {
      return await fn()
    }
    catch {
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}
```
:::

The test takes no real time, and one second passes on the fake clock. The key has the same effect as a call of [`vi.setTimerTickMode('nextTimerAsync')`](/guide/mocking/timers#tick-modes) at the start of the test.

[Limits and Rules](/guide/seeded-tests/limits-and-rules#fake-time) has the rules for time zones, for timers that are already fake, and for concurrent tests.
