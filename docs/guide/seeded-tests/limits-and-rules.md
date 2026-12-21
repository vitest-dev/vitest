---
title: Limits and Rules | Seeded Tests
outline: deep
---

# Limits and Rules {#limits-and-rules}

A seed repeats a failure only if it controls everything that the failure depends on. The [limits](#limits) list what a seed does not control, and where a feature does not work. The [rules](#rules) give the exact behavior in the cases that most tests never reach. You do not need to read this page from start to end: the other pages of the guide link to the section that they need.

## Limits {#limits}

### What a Seed Does Not Control {#what-a-seed-does-not-control}

- Real timers and real I/O, and the order of promises that wait for them.
- Other workers, child processes and iframes. They have their own random functions.
- Values of the operating system, for example ports, process IDs and names of temporary files.
- The start time of [fake timers](/guide/seeded-tests/fake-time) without a `now` option. They start at the real time, so a failure that depends on the date can pass on another day.

### Values That Are the Same in Every Repeat {#values-that-are-the-same-in-every-repeat}

Only the values of the test change between [repeats](/guide/seeded-tests/many-seeds). These values come from the run seed, so they do not change, and [shrinking](/guide/seeded-tests/shrinking) does not change them:

- [`vi.createRandom`](/api/vi#vi-createrandom) and [`project.createRandom`](/api/advanced/test-project#createrandom).
- Fake random values in `beforeAll` hooks and in fixtures of file and worker scope.
- Fake random values that a module takes when it loads.

### Inputs That Seeds Rarely Reach {#inputs-that-seeds-rarely-reach}

Each [repeat](/guide/seeded-tests/many-seeds) gets a new seed at random, and Vitest does not use the results of earlier runs to choose the next one. A case that needs several exact values at once is then very rare. A parser with a separate path for files that start with `%PDF` gets that start from `random.bytes(4)` once in about 4 billion inputs, so no count of repeats reaches the path.

Make such a case one of the choices of the input, as in [Build a Valid Value](/guide/seeded-tests/random-values#build-a-valid-value):

```ts
// half of the runs test a PDF header
const header = random.bool() ? new TextEncoder().encode('%PDF') : random.bytes(4)
```

[`expect.sometimes`](/guide/seeded-tests/many-seeds#check-that-the-seeds-reach-a-case) tells you when the seeds never reach a case that you expect.

### Fake Random Functions {#fake-random-functions}

The [fake functions](/guide/seeded-tests/fake-random) cannot make these values repeatable:

- Values of a library that loaded before the fake started and kept a reference to the real function. Use [`fakeRandom.enableGlobally`](/config/fakerandom#fakerandom-enableglobally).
- Values of libraries that keep random bytes in a pool, such as `nanoid` and `uuid`. They use the bytes of earlier calls first, so the values of a test depend on the tests before it in the same file.
- Keys, signatures and other values that OpenSSL creates in `node:crypto` and `crypto.subtle`. Load keys from fixed data in a fixture.

With a fixed [`seed`](/config/seed), the values repeat on every run. Do not use the fake for values that must be different on every run, such as rows in a database that keeps its data between runs.

### Concurrent Tests {#concurrent-tests}

On Node.js 24 and later, Vitest knows which [concurrent](/api/test#test-concurrent) test called a function. On Node.js 22 and in browser mode, it does not (see [Concurrent Tests](/guide/test-context#concurrent-tests)). There:

- [`fakeRandom`](/api/test#fakerandom) and the fake functions of [`vi.useFakeRandom`](/api/vi#vi-usefakerandom) throw an error in concurrent tests. Use [`context.random`](/guide/seeded-tests/random-values).
- [`expect.sometimes`](/api/expect#expect-sometimes) can count a call for the wrong test. Use `expect` from the [test context](/guide/test-context).

On all versions, a concurrent test cannot use [`fakeTimers`](/api/test#faketimers), because concurrent tests share a single clock.

### Projects and Browser Mode {#projects-and-browser-mode}

- Each project gets other values. In browser mode, each [browser instance](/config/browser/instances) is a separate project.
- After [shrinking](/guide/seeded-tests/shrinking), the screenshot and the [trace](/config/experimental#experimental-tracetimeline) of the failure show the failed seed, not the shrunk input.

## Rules {#rules}

### The Seed of a Test {#the-seed-of-a-test}

Vitest derives the seed of a test from the seed of the run, the project name, the file path, and the names of the test and its suites. See [Random Values](/guide/seeded-tests/random-values#the-values-of-a-test).

With the same run seed, the values of a test stay the same if you:

- run only this test or this file with a filter,
- shuffle the tests,
- add, remove or change other tests.

The values change if you:

- rename the test or one of its suites,
- move the test to another file or suite,
- run it in another project or browser instance,
- add or remove a random call before the call that you look at. Use a [fork](/guide/seeded-tests/random-values#forks) to limit this effect to one part of the test.

A [retry](/api/test#retry) runs the test again with the same values. Each [repeat](/guide/seeded-tests/many-seeds) gets different values.

### Repeats {#repeats}

These rules add to [Many Seeds](/guide/seeded-tests/many-seeds).

- `repeats: 99` adds 99 runs, so the test runs 100 times. The first run has the same values as the test without `repeats`.
- All repeats run, also after one of them fails. The test fails if at least one repeat fails.
- The `--repeats` flag and the [`repeats`](/config/repeats) config option do not change a test that sets `repeats` itself. To change the count of such tests from one place, set it with a [tag](/guide/seeded-tests/many-seeds#repeats-for-many-tests).
- With [`retry`](/api/test#retry), a failed repeat runs again with the same seed. If the retry passes, the repeat passes. If every failure of a repeat must fail the test, do not set `retry`.

A call to [`skip()`](/guide/test-context#skip) in a repeat has these effects:

- It skips only the current run. The other repeats run.
- The skipped run counts as a run, for example in `Failed  8 of 20 runs`, but it does not count as a failure.
- A test that skips in all of its runs is reported as skipped.
- [Shrinking](/guide/seeded-tests/shrinking) treats an input that skips as an input that does not fail.

### `expect.sometimes` {#expect-sometimes}

These rules add to [Check That the Seeds Reach a Case](/guide/seeded-tests/many-seeds#check-that-the-seeds-reach-a-case).

- Vitest checks the labels only in a test with `repeats`. A test without `repeats`, and a run with `--replay-seed`, do not fail because of a label.
- Only the runs that reach the call count. If most runs return or skip before the call, the error names a small count of runs.
- Calls with the same label count together, also from different places in the code.

### The Report of a Failed Seed {#the-report-of-a-failed-seed}

These rules add to [Failed Seeds](/guide/seeded-tests/failed-seeds).

- A test uses its seed if it reads `context.random`, calls a [fake random function](/guide/seeded-tests/fake-random), or has a [`now` range](/guide/seeded-tests/fake-time#a-start-time-from-the-seed). Only a failed test that used its seed gets the seed details. It gets the `Replay` row also without `repeats`.
- Seeds that fail at the same place in the code are in one block, with the error and the replay command of one of them. A failure at another place gets its own block.
- In a [merged report](/guide/cli#merge-reports), the replay command of a test has the flags and the seed of the run that tested its file.

### The Second Run of a Failed Seed {#the-second-run-of-a-failed-seed}

Vitest runs a failed seed again to check that the failure repeats. See [A Failure That Does Not Repeat](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat).

- A seed of a test with `repeats` or `seeds` gets the second run. A test with neither gets it only before [shrinking](/guide/seeded-tests/shrinking).
- A seed that timed out does not run again.
- With [`retry`](/api/test#retry), the retries take the place of the second run.
- The second run does not change the result of the test.
- The second run is in the same process as the failed run. The [replay](/guide/cli#replay-seed) command starts a new process and runs only this test, so it can give a different result if the test depends on state of other tests.

### Shrinking {#shrinking}

These rules add to [Shrinking](/guide/seeded-tests/shrinking).

Vitest does not shrink the input in these cases:

- The failure does not [repeat](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat) with the same seed.
- The test timed out, because each shrinking run could take the full timeout.
- The test has no `repeats` or `seeds`, and reads only the values of [fake random functions](/guide/seeded-tests/fake-random). To shrink these values, add the seed to [`seeds`](/api/test#seeds).
- The failure reached the [`bail`](/config/bail) limit.

Shrinking itself follows these rules:

- Vitest shrinks only one of the seeds that fail at the same place.
- Shrinking changes one random number at a time. It can therefore stop at an input that becomes simpler only if 2 numbers change together.
- If the `Shrunk` row is yellow, the shrunk input did not fail again in the same way. The error and the `Replay` row are then for the failed seed, and not for the shrunk input.
- Shrinking runs do not report their logs, annotations and artifacts, and their snapshots are not saved.
- If a timer or a promise of a shrinking run throws after the run, Vitest shows these unhandled errors as one error for each place, with the count.

Shrinking cannot change these values:

- The values of `beforeAll` hooks, of fixtures of file and worker scope, and of [`vi.createRandom`](/api/vi#vi-createrandom). They come from the run seed.
- The values of a library with its own generator, which gets only a seed from `random`. For fast-check, use [`random.draw`](/guide/recipes/property-based-seed). faker can [read its numbers from `random`](/guide/recipes/reproducible-fake-data#a-faker-fixture).

### Kept Examples and Seeds {#kept-examples-and-seeds}

These rules add to [Kept Seeds and Examples](/guide/seeded-tests/kept-seeds).

- Each entry of [`examples`](/api/test#examples) and [`seeds`](/api/test#seeds) adds one run before the other runs. It does not change the count of repeats.
- A key of an example that no call uses fails the test, for example after you rename a label.

#### A Tape That Does Not Fit the Code {#a-tape-that-does-not-fit-the-code}

A seed and its tape depend on the code of the test. If the test reads another count of random values than the tape has, the summary of the run says so:

<<< ./snippets/tape-mismatch.ansi [Output]

The entry then does not test the original input. Update it or remove it.

### Fake Time {#fake-time}

These rules add to [Fake Time](/guide/seeded-tests/fake-time).

- Each retry and each repeat gets a new clock.
- A `now` range includes `min` and `max`.
- The start time from a seed is the same on every machine. Local dates also depend on the [time zone](/guide/common-errors#time-zone-does-not-change-in-worker-threads).
- The test fails if the timers are already fake when it starts, for example after `vi.useFakeTimers()` in a `beforeAll` hook.
- [`vi.useFakeTimers()`](/api/vi#vi-usefaketimers) does not accept a `now` range.
- `fakeTimers: false` turns off the option that the test gets from its suite or from a [tag](/guide/test-tags).
- A [concurrent](/api/test#test-concurrent) test cannot use the option. See [Concurrent Tests](#concurrent-tests).
