---
title: traceTimeline | Config
outline: deep
---

# traceTimeline <Version>5.2.0</Version> {#tracetimeline}

- **Type:** `boolean`
- **Default:** `true`
- **CLI:** `--traceTimeline`, `--no-traceTimeline`

Records the [`expect.poll`](/api/expect#poll), [`vi.waitFor`](/api/vi#vi-waitfor), and [`vi.waitUntil`](/api/vi#vi-waituntil) steps of each test, and prints them as a timeline under the error when the test fails. This shows what the test waited on before it failed and how long each wait took, which helps with flaky tests that wait on servers, queues, or file watchers.

<<< ./snippets/trace-timeline-failure.ansi [Error report]

Only failed attempts keep their steps, so the option adds almost no overhead to passing tests. Set it to `false` to leave the timeline out of failure output:

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    traceTimeline: false,
  },
})
```

[Vitest UI](/guide/ui) and the [HTML reporter](/guide/reporters#html-reporter) show the same steps in the trace viewer, without DOM snapshots.

Step locations are resolved like error stacks, so a step in a helper file points at that file, and a step in a [`vi.defineHelper`](/api/vi#vi-definehelper) helper points at the line that called the helper.

The `message` option of `expect.poll`, `vi.waitFor`, and `vi.waitUntil` names the step, as with `user saved (vi.waitUntil)` in the report above.

To add steps for your own code, call [`vi.mark`](/api/vi#vi-mark). A group around an async phase, such as seeding a database, nests the steps that run inside it. The [Explaining an Async Test Failure](/guide/recipes/explain-async-failure) recipe walks through a failure with both.

In [concurrent tests](/api/test#test-concurrent), steps belong to the test that started them on Node.js 24 and later. See [Concurrent Tests](/guide/test-context#concurrent-tests) for the limits on Node.js 22.

The option applies to projects that don't run in browser mode. Browser mode records its own timeline with [`browser.traceView`](/config/browser/traceview), so `traceTimeline` has no effect there.
