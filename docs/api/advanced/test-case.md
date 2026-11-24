# TestCase

The `TestCase` class represents a single test. This class is only available in the main thread. Refer to the ["Runner API"](/api/advanced/runner#tasks) if you are working with runtime tasks.

The `TestCase` instance always has a `type` property with the value of `test`. You can use it to distinguish between different task types:

```ts
if (task.type === 'test') {
  task // TestCase
}
```

## project

This references the [`TestProject`](/api/advanced/test-project) that the test belongs to.

## module

This is a direct reference to the [`TestModule`](/api/advanced/test-module) where the test is defined.

## name

This is a test name that was passed to the `test` function.

```ts
import { test } from 'vitest'

// [!code word:'the validation works correctly']
test('the validation works correctly', () => {
  // ...
})
```

## fullName

The name of the test including all parent suites separated with `>` symbol. This test has a full name "the validation logic > the validation works correctly":

```ts
import { describe, test } from 'vitest'

// [!code word:'the validation works correctly']
// [!code word:'the validation logic']
describe('the validation logic', () => {
  test('the validation works correctly', () => {
    // ...
  })
})
```

## id

This is test's unique identifier. This ID is deterministic and will be the same for the same test across multiple runs. The ID is based on the [project](/api/advanced/test-project) name, module ID and test order.

The ID looks like this:

```
1223128da3_0_0
^^^^^^^^^^ the file hash
           ^ suite index
             ^ test index
```

::: tip
You can generate file hash with `generateFileHash` function from `vitest/node` which is available since Vitest 3:

```ts
import { generateFileHash } from 'vitest/node'

const hash = generateFileHash(
  '/file/path.js', // relative path
  undefined, // the project name or `undefined` is not set
)
```

:::

::: danger
Don't try to parse the ID. It can have a minus at the start: `-1223128da3_0_0_0`.
:::

## location

The location in the module where the test was defined. Locations are collected only if [`includeTaskLocation`](/config/includetasklocation) is enabled in the config. Note that this option is automatically enabled if `--reporter=html`, `--ui` or `--browser` flags are used.

The location of this test will be equal to `{ line: 3, column: 1 }`:

```ts:line-numbers {3}
import { test } from 'vitest'

test('the validation works correctly', () => {
  // ...
})
```

## parent

Parent [suite](/api/advanced/test-suite). If the test was called directly inside the [module](/api/advanced/test-module), the parent will be the module itself.

## options

```ts
interface TaskOptions {
  readonly each: boolean | undefined
  readonly fails: boolean | undefined
  readonly concurrent: boolean | undefined
  readonly shuffle: boolean | undefined
  readonly retry: number | undefined
  readonly repeats: number | undefined
  readonly tags: string[] | undefined
  readonly timeout: number | undefined
  readonly mode: 'run' | 'only' | 'skip' | 'todo'
}
```

The options that test was collected with.

## tags <Version>4.1.0</Version> {#tags}

[Tags](/guide/test-tags) that were implicitly or explicitly assigned to the test.

## ok

```ts
function ok(): boolean
```

Checks if the test did not fail the suite. If the test is not finished yet or was skipped, it will return `true`.

## meta

```ts
function meta(): TaskMeta
```

Custom [metadata](/api/advanced/metadata) that was attached to the test during its execution. The meta can be attached by assigning a property to the `ctx.task.meta` object during a test run:

```ts {3,6}
import { test } from 'vitest'

test('the validation works correctly', ({ task }) => {
  // ...

  task.meta.decorated = false
})
```

If the test did not finish running yet, the meta will be an empty object, unless it has static meta:

```ts
test('the validation works correctly', { meta: { decorated: true } })
```

Since Vitest 4.1, Vitest inherits [`meta`](/api/advanced/test-suite#meta) property defined on the [suite](/api/advanced/test-suite).

## result

```ts
function result(): TestResult
```

Test results. If test is not finished yet or was just collected, it will be equal to `TestResultPending`:

```ts
export interface TestResultPending {
  /**
   * The test was collected, but didn't finish running yet.
   */
  readonly state: 'pending'
  /**
   * Pending tests have no errors.
   */
  readonly errors: undefined
}
```

If the test was skipped, the return value will be `TestResultSkipped`:

```ts
interface TestResultSkipped {
  /**
   * The test was skipped with `skip` or `todo` flag.
   * You can see which one was used in the `options.mode` option.
   */
  readonly state: 'skipped'
  /**
   * Skipped tests have no errors.
   */
  readonly errors: undefined
  /**
   * A custom note passed down to `ctx.skip(note)`.
   */
  readonly note: string | undefined
}
```

::: tip
If the test was skipped because another test has `only` flag, the `options.mode` will be equal to `skip`.
:::

If the test failed, the return value will be `TestResultFailed`:

```ts
interface TestResultFailed {
  /**
   * The test failed to execute.
   */
  readonly state: 'failed'
  /**
   * Errors that were thrown during the test execution.
   */
  readonly errors: ReadonlyArray<TestError>
}
```

If the test passed, the return value will be `TestResultPassed`:

```ts
interface TestResultPassed {
  /**
   * The test passed successfully.
   */
  readonly state: 'passed'
  /**
   * Errors that were thrown during the test execution.
   */
  readonly errors: ReadonlyArray<TestError> | undefined
}
```

::: warning
Note that the test with `passed` state can still have errors attached - this can happen if `retry` was triggered at least once. Use [`attempts()`](#attempts) to see which run produced each error.
:::

The errors of a [replay](#attempts) of a failed seed are not in `errors`. They are only in the attempt of the replay, so each failed run has its errors 1 time in `errors`.

## diagnostic

```ts
function diagnostic(): TestDiagnostic | undefined
```

Useful information about the test like duration, memory usage, etc:

```ts
interface TestDiagnostic {
  /**
   * If the duration of the test is above `slowTestThreshold`.
   */
  readonly slow: boolean
  /**
   * The amount of memory used by the test in bytes.
   * This value is only available if the test was executed with `logHeapUsage` flag.
   */
  readonly heap: number | undefined
  /**
   * The time it takes to execute the test in ms.
   */
  readonly duration: number
  /**
   * The time in ms when the test started.
   */
  readonly startTime: number
  /**
   * The amount of times the test was retried.
   */
  readonly retryCount: number
  /**
   * The amount of times the test was repeated as configured by `repeats` option.
   * This value can be lower if the test failed during the repeat and no `retry` is configured.
   */
  readonly repeatCount: number
  /**
   * If test passed on a second retry.
   */
  readonly flaky: boolean
}
```

::: info
`diagnostic()` will return `undefined` if the test was not scheduled to run yet.
:::

## attempts <Version>5.1.0</Version> {#attempts}

```ts
function attempts(): ReadonlyArray<TestAttempt>
```

Results of every run of the test, in execution order. A test runs more than once when [`retry`](/config/retry) or [`repeats`](/api/test#repeats) is configured, and each run produces one entry. Unlike `result()`, which only reports the final outcome and merges errors from all runs except the replays of failed seeds, each attempt keeps its own state, errors and timing.

```ts
interface TestAttempt {
  /**
   * The state of this attempt. `fails` tests are already inverted,
   * so an expected failure is reported as `passed`.
   */
  readonly state: 'passed' | 'failed' | 'skipped'
  /**
   * Errors thrown during this attempt only.
   */
  readonly errors: ReadonlyArray<TestError> | undefined
  /**
   * How long in milliseconds the attempt took to run.
   */
  readonly duration: number
  /**
   * Time in milliseconds when the attempt started.
   */
  readonly startTime: number
  /**
   * The zero-based retry index within the current repeat.
   */
  readonly retryIndex: number
  /**
   * The zero-based repeat index.
   */
  readonly repeatIndex: number
  /**
   * Whether the attempt is the second run of a failed seed. It is not a
   * retry, although it has a `retryIndex` of 1. Its errors are only in this
   * attempt, not in `result().errors`.
   * @experimental
   */
  readonly replay: boolean
  /**
   * The seed of `context.random` as 16 hexadecimal digits, if the attempt
   * used it or the functions of `vi.useFakeRandom()`.
   * @experimental
   */
  readonly seed: string | undefined
  /**
   * The zero-based index of the entry in the `examples` option, if the
   * attempt ran an example. The examples run before the other repeats, and an
   * example has no seed.
   * @experimental
   */
  readonly example: number | undefined
  /**
   * The result of shrinking: the simplest random input that fails in the same way.
   * The errors of every run of the seed are the errors of that input.
   * @experimental
   */
  readonly shrink: TestAttemptShrink | undefined
}
```

For example, a test with `retry: 2` that passes on its third run returns:

```ts
[
  { state: 'failed', retryIndex: 0, repeatIndex: 0, errors: [/* ... */] },
  { state: 'failed', retryIndex: 1, repeatIndex: 0, errors: [/* ... */] },
  { state: 'passed', retryIndex: 2, repeatIndex: 0, errors: undefined },
]
```

With [`repeats`](/api/test#repeats), each repeat gets its own seed. Without `retry`, a failed repeat that used its seed runs 1 more time to check that it fails with the same error. This replay has `replay: true` and `retryIndex: 1`, but it does not count in `diagnostic().retryCount`. Its errors are only in its attempt, not in [`result().errors`](#result):

```ts
[
  { state: 'passed', retryIndex: 0, repeatIndex: 0, seed: 'aae92fc53aaa1d2e' },
  { state: 'failed', retryIndex: 0, repeatIndex: 1, seed: '3fa2c9e1b07d5a44' },
  { state: 'failed', retryIndex: 1, repeatIndex: 1, replay: true, seed: '3fa2c9e1b07d5a44' },
  { state: 'passed', retryIndex: 0, repeatIndex: 2, seed: '5fd3dabb6d1efc9f' },
]
```

After [shrinking](/guide/seeded-tests#shrink-a-failure), the last run of the failed seed has `shrink`, and the runs of the seed have the errors of the shrunk input:

```ts
[
  {
    state: 'failed',
    retryIndex: 0,
    repeatIndex: 0,
    seed: '4b22ec81796e2c5c',
    errors: [/* expected [] to deeply equal [ 501 ] */],
  },
  // the second run of the failed seed
  {
    state: 'failed',
    retryIndex: 1,
    repeatIndex: 0,
    replay: true,
    seed: '4b22ec81796e2c5c',
    errors: [/* expected [] to deeply equal [ 501 ] */],
    shrink: {
      tape: 'AQEAAwKr1arVAtHf-sAH',
      shrunk: true,
      timedOut: false,
      originalError: 'AssertionError: expected [ 142, 500, 432 ] to deeply equal [ 142, 891, 914, 546, 714, 500, 432 ]',
      values: 3,
      initialValues: 15,
      runs: 163,
      duration: 412,
      calls: [{ text: 'jobs → [ 501 ]' }],
      callCount: 1,
      reproduced: true,
      example: '{ jobs: [501] }',
    },
  },
]
```

```ts
interface TestAttemptShrink {
  /**
   * `'timeout'` if shrinking did not run, because the test timed out:
   * each shrinking run can take the full timeout.
   */
  skipped?: 'timeout'
  /**
   * The random values of the shrunk input. Replay it with
   * `--replay-seed <seed>:<tape>`, or keep it as `'<seed>:<tape>'` in
   * `seeds`. Only an attempt that shrunk has it.
   */
  tape?: string
  /** Whether shrinking found a simpler input that fails in the same way. */
  shrunk: boolean
  /** Shrinking stopped at the time limit, so a simpler input can exist. */
  timedOut: boolean
  /** The run was cancelled during shrinking, so a simpler input can exist. */
  cancelled?: boolean
  /** The first line of the first error of the failed attempt. */
  originalError?: string
  /** The count of random values of the shrunk input. */
  values: number
  /** The count of random values of the failed attempt. */
  initialValues: number
  /** The count of shrinking runs. */
  runs: number
  /** How long shrinking took, in milliseconds. */
  duration: number
  /**
   * At most 10 random values of the shrunk input in the order of the calls:
   * the value of each outer `span` and `many`, each other call, the call of
   * each fake random function, and each fake timer that the seed changed.
   * Above 10, the values that are not the simplest ones come first.
   */
  calls: {
    /** The call with its arguments and its result. */
    text: string
    /** The place of a call without a label in the code. */
    location?: { file: string; line: number; column: number }
    /** The count of equal calls that follow each other at the same place. */
    count?: number
  }[]
  /** The count of lines of the random values of the shrunk input. */
  callCount: number
  /** Whether the last run of the shrunk input failed in the same way. */
  reproduced: boolean
  /**
   * The values of the outer `span` and `many` calls of the smallest input as
   * the text of an entry of the `examples` option, if the test read every
   * random value in them and each value has a literal. A long entry has more
   * lines.
   */
  example?: string
}
```

::: info
`attempts()` returns an empty array if the test has not run yet.
:::

## annotations

```ts
function annotations(): ReadonlyArray<TestAnnotation>
```

[Test annotations](/guide/test-annotations) added via the [`task.annotate`](/guide/test-context#annotate) API during the test execution.

Each annotation has the `retryIndex` and `repeatIndex` of the [attempt](#attempts) that added it. The output of a failed test shows only the annotations of the attempts with the shown error.

## artifacts <Version type="experimental">4.0.11</Version> <Experimental /> {#artifacts}

```ts
function artifacts(): ReadonlyArray<TestArtifact>
```

[Test artifacts](/api/advanced/artifacts) recorded via the `recordArtifact` API during the test execution.

## toTestSpecification <Version>4.1.0</Version> {#totestspecification}

```ts
function toTestSpecification(): TestSpecification
```

Returns a new [test specification](/api/advanced/test-specification) that can be used to filter or run this specific test case.

## logs <Version>5.0.0</Version> {#logs}

```ts
function logs(): ReadonlyArray<UserConsoleLog>
```

Console logs recorded during the test execution.

```ts
interface UserConsoleLog {
  /**
   * The printed text.
   */
  content: string
  /**
   * The stack trace of the console call. Set only when `printConsoleTrace` is enabled.
   */
  origin?: string
  /**
   * Whether the log comes from browser mode.
   */
  browser?: boolean
  type: 'stdout' | 'stderr'
  /**
   * The id of the task that printed the log.
   */
  taskId?: string
  /**
   * Time in milliseconds when the log was printed.
   */
  time: number
  size: number
  /**
   * The zero-based retry index of the attempt that printed the log.
   */
  retryIndex?: number
  /**
   * The zero-based repeat index of the attempt that printed the log.
   */
  repeatIndex?: number
}
```
