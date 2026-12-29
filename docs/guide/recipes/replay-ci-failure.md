---
title: A CI Failure on a Local Machine | Recipes
description: "Run a seeded test that failed in CI again on your machine with its replay command."
---

# A CI Failure on a Local Machine {#a-ci-failure-on-a-local-machine}

A test with random values fails in CI and passes on your machine, because each run gets a new [seed](/config/seed). The CI log has the command that repeats the failure.

## 1. Find the Replay Command {#find-the-replay-command}

Vitest prints the command after the error of each failed test that used its seed:

<<< ../seeded-tests/snippets/queue-failed-rows.ansi [Output]

With the [GitHub Actions reporter](/guide/reporters#github-actions-reporter), the job summary also lists the commands in its "Failed Seeds" section.

## 2. Run It on the Same Commit {#run-it-on-the-same-commit}

```sh
git checkout <commit of the CI run>
npx vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 46f01f11a800ae42
```

The test runs once with the failed seed, and fails in the same way as in CI. Run the command again as often as you need. [Debugging a Failed Seed](/guide/seeded-tests/debugging) shows how to print the input and how to stop in a debugger.

## 3. Shrink the Input {#shrink-the-input}

Add `--shrink` to [shrink](/guide/seeded-tests/shrinking) the input to a simpler input that fails in the same way:

```sh
npx vitest run src/queue.test.ts -t '^the queue keeps every job$' --seed 0 --replay-seed 46f01f11a800ae42 --shrink
```

<<< ../seeded-tests/snippets/queue-keep.ansi [Output]

## If the Command Passes {#if-the-command-passes}

Then the failure depends on more than the seed:

- The command runs only a single test. If the failure needs state of another test in the file, run the whole file with the seed of the run: `vitest run src/queue.test.ts --seed 0`.
- The test reads the real time, or uses a real service. See [A Failure That Does Not Repeat](/guide/seeded-tests/debugging#a-failure-that-does-not-repeat).

## A Seed That You Know Before the Run {#a-seed-that-you-know-before-the-run}

Set the commit hash as the seed in CI. Then a rerun of the job tests the same values, and all [shards](/guide/cli#shard) use a single seed:

```yaml
- run: npx vitest run --seed=${{ github.sha }}
```

```sh
# the same run on your machine
npx vitest run --seed $(git rev-parse HEAD)
```
