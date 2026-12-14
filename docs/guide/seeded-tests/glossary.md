---
title: Glossary and FAQ | Seeded Tests
outline: deep
---

# Glossary and FAQ {#glossary-and-faq}

## Glossary {#glossary}

### Example {#example}

The input of a test in a form that you can read: the results of its labeled [`span`](/api/random#span), [`many`](/api/random#many) and [`draw`](/api/random#draw) calls. The [`examples`](/guide/seeded-tests/kept-seeds#examples) option runs an example on every run.

### Fake clock {#fake-clock}

The clock that replaces `Date` and the timers while a test runs. The [`fakeTimers`](/guide/seeded-tests/fake-time) option gives each run of a test a new one.

### Fake random functions {#fake-random-functions}

Replacements for `Math.random()` and the random functions of `crypto`. Their values come from the seed of the test. See [Fake Random Functions](/guide/seeded-tests/fake-random).

### Fork {#fork}

A random source with a label that is independent of the source that made it. A new random call in one fork does not change the values of another. See [Forks](/guide/seeded-tests/random-values#forks).

### Fuzzing {#fuzzing}

Running code with many generated inputs to find one that makes it fail. A seeded test with [`repeats`](/guide/seeded-tests/many-seeds) is a fuzz test: each repeat gets a new input from a new seed, and a failed input can run again with its seed.

### Kept seed {#kept-seed}

A seed in the [`seeds`](/guide/seeded-tests/kept-seeds#seeds) option of a test. It runs on every run, before the runs with new seeds.

### Label {#label}

The name that you give to a fork, a span, an array of `many`, or a value of `draw`. Labels name the values in the output of shrinking, and they are the keys of an example.

### Random source {#random-source}

The object that returns random values, with methods such as `int`, `pick` and `uuid`. A test gets its source as [`context.random`](/guide/seeded-tests/random-values). The [Random API](/api/random) lists the methods.

### Repeat {#repeat}

One more run of a test in the same run of Vitest, with a seed of its own. The [`repeats`](/guide/seeded-tests/many-seeds) option sets the count.

### Replay {#replay}

A run of one test with a seed that failed before. You start a replay with the [replay command](/guide/seeded-tests/failed-seeds#replay-a-seed) of a report. Vitest also makes a replay by itself, to check that a [failure repeats](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat).

### Run seed {#run-seed}

The seed of a run of Vitest, which is the value of the [`seed`](/config/seed) option. All other seeds of the run come from it.

### Seed {#seed}

A value from which a generator makes a sequence of random numbers. The same seed always gives the same sequence.

### Seed of a test {#seed-of-a-test}

The seed that Vitest derives for one test from the run seed, the project, the file, and the names of the test and its suites. Reports show it as 16 hexadecimal digits, for example in `--replay-seed 46f01f11a800ae42`.

### Shrinking {#shrinking}

After a failure, Vitest runs the test again with fewer and simpler random values, and looks for a simpler input that fails in the same way. The [`shrink`](/config/shrink) option turns it on. See [Shrinking](/guide/seeded-tests/shrinking).

### Shrunk input {#shrunk-input}

The result of [shrinking](#shrinking): an input with fewer and simpler random values that fails in the same way as the failed seed.

### Simulation test {#simulation-test}

A test in which the seed controls every random part of a system: the data, the time, and the faults of the network or the disk. See [Simulation Tests](/guide/seeded-tests/simulation-tests).

### Span {#span}

A group of random calls that make one value, with a label. Shrinking removes or simplifies the value as a whole. See [`span`](/api/random#span).

### Tape {#tape}

The list of the random numbers of one input, as a short text. A tape follows its seed after a colon: `46f01f11a800ae42:AQEAAwKr1arVAoT2goEI`. After shrinking, the replay command and the `Keep` row use a tape to run the shrunk input.

### Tick mode {#tick-mode}

The way in which a fake clock moves forward. With [`tickMode: 'nextTimerAsync'`](/guide/seeded-tests/fake-time#async-code), the clock goes to the next timer by itself while the test waits.

## FAQ {#faq}

### Why does my test fail in CI and pass on my machine? {#why-does-my-test-fail-in-ci-and-pass-on-my-machine}

Each run gets a new seed, so the 2 runs tested different values. The CI log has a command that runs the failed values again. See [A CI Failure on a Local Machine](/guide/recipes/replay-ci-failure).

### Why did the values of my test change? {#why-did-the-values-of-my-test-change}

Without a `seed` option, they change on every run. With the same seed, they change when you rename or move the test, or when you add a random call before the others. See [The Seed of a Test](/guide/seeded-tests/limits-and-rules#the-seed-of-a-test).

### Why does the replay command pass? {#why-does-the-replay-command-pass}

The failure depends on more than the seed: state of another run or another test, the real time, real I/O, or a change in the code after the failed run. See [A Failure That Does Not Repeat](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat).

### Why is there no `Replay` row below my failed test? {#why-is-there-no-replay-row-below-my-failed-test}

The test did not use its seed: it read no value from `context.random` or from a fake random function, and it has no `now` range. Vitest adds the seed details only to a test that used its seed.

### What is the difference between `retry` and `repeats`? {#what-is-the-difference-between-retry-and-repeats}

[`retry`](/api/test#retry) runs a failed test again with the same values, and the test passes if one of these runs passes. [`repeats`](/api/test#repeats) runs the test again with different values, also after a run that passed, and the test fails if one of these runs fails.

### Why does `--repeats` not change my test? {#why-does-repeats-not-change-my-test}

The test sets `repeats` in its options, and the flag changes only tests without a count. Set the count with a [tag](/guide/seeded-tests/many-seeds#repeats-for-many-tests).

### Do the values change when a test runs again in watch mode? {#do-the-values-change-when-a-test-runs-again-in-watch-mode}

No. Watch mode keeps the seed for the whole session, so a test gets the same values each time it runs again. See [`seed`](/config/seed#a-new-seed-on-every-run).

### Should I set a fixed `seed` in the config? {#should-i-set-a-fixed-seed-in-the-config}

A fixed seed gives the same values on every run. That is what a snapshot of random values needs, but the tests then never check new values. A middle way is the commit hash as the seed in CI. See [The Seed of the Run](/guide/seeded-tests/random-values#the-seed-of-the-run).

### Should I keep an example or a seed? {#should-i-keep-an-example-or-a-seed}

Keep what the `Keep` row shows. An example holds the values, so it tests the same input after the code changes. A seed holds random numbers, which can give other values after a change. See [An Example or a Seed](/guide/seeded-tests/kept-seeds#an-example-or-a-seed).

### Is a seeded test a fuzz test? {#is-a-seeded-test-a-fuzz-test}

Yes, when it has repeats: it runs the code with many generated inputs, which is what [fuzzing](#fuzzing) means. Vitest picks each seed at random, so a case that needs several exact values rarely comes up. See [Inputs That Seeds Rarely Reach](/guide/seeded-tests/limits-and-rules#inputs-that-seeds-rarely-reach).

### Can I use fast-check or faker with the seed of Vitest? {#can-i-use-fast-check-or-faker-with-the-seed-of-vitest}

Yes. For fast-check, use [`random.draw`](/api/random#draw) with an adapter that you register with [`vi.addRandomAdapter`](/api/vi#vi-addrandomadapter). For faker, see [Reproducible Fake Data](/guide/recipes/reproducible-fake-data).

### Is shrinking safe for a test that writes to a database? {#is-shrinking-safe-for-a-test-that-writes-to-a-database}

Only if each run starts from the same state, because shrinking runs the test many times. See [Tests with Side Effects](/guide/seeded-tests/shrinking#tests-with-side-effects).

### Do seeded tests work with `test.concurrent` and in browser mode? {#do-seeded-tests-work-with-test-concurrent-and-in-browser-mode}

`context.random` works everywhere. Fake random functions and `expect.sometimes` have limits in concurrent tests on Node.js 22 and in browser mode, and a concurrent test cannot use `fakeTimers`. See [Limits and Rules](/guide/seeded-tests/limits-and-rules#concurrent-tests).
