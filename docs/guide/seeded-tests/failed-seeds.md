---
title: Failed Seeds | Seeded Tests
outline: deep
---

# Failed Seeds {#failed-seeds}

A failure of a seeded test helps you only if you can get it back. Vitest therefore adds the seed details to the report of each failed test that used its seed:

<<< ./snippets/queue-failed.ansi [Output]

The error, the stack and the code frame come from one of the failed runs. The rows below them describe all of them:

| Row                                    | Meaning                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Failed`                               | How many runs failed at this place in the code. It also names a failed [kept seed or example](/guide/seeded-tests/kept-seeds)                                 |
| `Replay`                               | A command that runs the test once with a seed that failed                                                                                                     |
| `Reproduced`                           | Shown only if the seed did not fail again in the same way. See [A Failure That Does Not Repeat](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat) |
| `Original`, `Shrunk`, `Values`, `Keep` | The result of [shrinking](/guide/seeded-tests/shrinking)                                                                                                      |

Here 71 of the 100 runs failed at the same line, so Vitest shows them as one block with one replay command. Runs that fail at another place in the code get a block of their own.

## Replay a Seed {#replay-a-seed}

Copy the command from the `Replay` row and run it:

```sh
vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 46f01f11a800ae42
```

The command has everything that the failure depends on:

- The file and the `-t` filter select the test.
- [`--seed`](/config/seed) is the seed of the failed run. Values outside of the test come from it, for example in `beforeAll` hooks.
- [`--replay-seed`](/guide/cli#replay-seed) is the seed of the test in the run that failed. With this flag, Vitest runs each selected test once with this seed, without its other repeats.

The run fails with the same values and the same error, as often as you start it. [Debugging a Failed Seed](/guide/seeded-tests/debugging) shows how to go from this command to the cause of the failure.

## Seeds in Reports {#seeds-in-reports}

The seed details are not only in the terminal. Each reporter has them, so you find the replay command in the place where you read the results of a CI job:

| Report                                                     | Seed details                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [JSON](/guide/reporters#json-reporter)                     | `failedSeeds` of each test, and `runSeed`                                            |
| [JUnit](/guide/reporters#junit-reporter)                   | `vitest.seed` and `vitest.runSeed` properties, and the details in `<failure>`        |
| [TAP](/guide/reporters#tap-reporter)                       | `# failed` and `# replay` comments                                                   |
| [GitHub Actions](/guide/reporters#github-actions-reporter) | One annotation for each place, and a "Failed Seeds" section in the job summary       |
| [Vitest UI and the HTML report](/guide/ui#seeds)           | The run seed, the details of each error, and a button that copies the replay command |

See [The Report of a Failed Seed](/guide/seeded-tests/limits-and-rules#the-report-of-a-failed-seed) for the tests that get these details, and for merged reports.
