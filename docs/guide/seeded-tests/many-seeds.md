---
title: Many Seeds | Seeded Tests
outline: deep
---

# Many Seeds {#many-seeds}

One run of a seeded test checks one input. A bug that only one input in 50 shows can stay hidden for weeks. The [`repeats`](/api/test#repeats) option runs the test again in the same run, each time with a new seed, so a rare input comes up much sooner:

::: code-group

```ts [src/queue.test.ts]
import { expect, test } from 'vitest'
import { enqueue } from './queue.js'

test('the queue keeps every job', { repeats: 99 }, ({ random }) => {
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

`repeats: 99` adds 99 runs to the first one, so the test runs 100 times. Each repeat gets different values from [`context.random`](/guide/seeded-tests/random-values), from [fake random functions](/guide/seeded-tests/fake-random) and from a [`now` range](/guide/seeded-tests/fake-time#a-start-time-from-the-seed).

The test fails if at least one repeat fails, and the report shows [how many seeds failed](/guide/seeded-tests/failed-seeds) and how to run one of them again.

Running code with many generated inputs to find one that fails is also called _fuzzing_. A test with repeats is a fuzz test whose inputs come from seeds, so each failure that it finds can run again.

## What Runs for Each Repeat {#what-runs-for-each-repeat}

Each repeat is a [full run of the test](/guide/lifecycle#within-each-test-file), with the hooks and fixtures that belong to a test. Hooks and fixtures of a wider scope run once for all repeats:

<script setup>
import ArrowDown from '../../.vitepress/components/ArrowDown.vue'
import ArrowLoop from '../../.vitepress/components/ArrowLoop.vue'
import Box from '../../.vitepress/components/Box.vue'
</script>

<div style="display: flex; flex-direction: column; align-items: center; padding: 2rem 2.5rem 2rem 0; max-width: 26rem;">
  <Box><span><strong>Once</strong><br><code>aroundAll</code>, <code>beforeAll</code><br>fixtures of file and worker scope</span></Box>
  <ArrowDown />
  <div style="position: relative; width: 100%;">
    <Box><span><strong>Each repeat</strong><br>fixtures of test scope<br><code>aroundEach</code>, <code>beforeEach</code><br>the test<br><code>afterEach</code></span></Box>
    <ArrowLoop />
  </div>
  <ArrowDown />
  <Box><span><strong>Once</strong><br><code>afterAll</code></span></Box>
</div>

A repeat therefore starts from the same state as the first run if `beforeEach` or a fixture of test scope creates this state. State that a `beforeAll` hook creates is shared by all repeats, and a repeat can see what the repeat before it changed.

See [Repeats](/guide/seeded-tests/limits-and-rules#repeats) for the rules that apply together with `retry` and `skip()`.

## Repeats for Many Tests {#repeats-for-many-tests}

The count of repeats is a balance between the time of a run and the chance to find a rare input, and it is usually different on your machine and in a nightly job. Set it in one place with a [tag](/guide/test-tags), and not in each test:

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    tags: [
      { name: 'simulation', repeats: process.env.NIGHTLY ? 1999 : 99 },
    ],
  },
})
```

```ts
test('the queue keeps every job', { tags: 'simulation' }, ({ random }) => {
  // ...
})
```

The [`repeats`](/config/repeats) config option and the `--repeats` flag set a count for every test that has no count of its own. This is also a fast way to [find flaky tests](/guide/recipes/find-flaky-tests):

```sh
vitest run --repeats 99
```

## Check That the Seeds Reach a Case {#check-that-the-seeds-reach-a-case}

A test can pass with every seed and still miss the case that you wrote it for. A fault with a chance of 0.1% probably never occurs in 100 repeats, and a mistake in the test setup can make it impossible.

[`expect.sometimes`](/api/expect#expect-sometimes) marks such a case. It does not fail when its condition is false. It fails the test when the condition was false in every repeat. For example, in the `send` method of the [simulated network](/guide/seeded-tests/simulation-tests#pass-each-random-part-as-a-dependency), with a chance of 0.1% to lose a message:

```ts [test/simulated-network.ts]
send(deliver: () => void): void {
  const { lost, delay } = this.random.span('message', () => ({
    lost: this.random.bool(0.001),
    delay: this.random.int(1, 100),
  }))
  expect.sometimes(lost, 'a lost message')
  if (!lost) {
    setTimeout(deliver, delay)
  }
}
```

If no repeat loses a message, the test fails with a `NeverReachedError` that names the label and the count of runs. You then know that the test does not check what you expect. Make the case more likely, or add repeats.
