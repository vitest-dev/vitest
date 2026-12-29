---
title: Command Line Interface | Guide
outline: deep
---

# Command Line Interface

## Commands

### `vitest`

Start Vitest in the current directory. Will enter the watch mode in development environment and run mode in CI (or non-interactive terminal) automatically.

You can pass an additional argument as the filter of the test files to run. For example:

```bash
vitest foobar
```

Will run only the test file that contains `foobar` in their paths. This filter only checks inclusion and doesn't support regexp or glob patterns (unless your terminal processes it before Vitest receives the filter).

Since Vitest 3, you can also specify the test by filename and line number:

```bash
$ vitest basic/foo.test.ts:10
```

::: warning
Note that Vitest requires the full filename for this feature to work. It can be relative to the current working directory or an absolute file path.

```bash
$ vitest basic/foo.js:10 # ✅
$ vitest ./basic/foo.js:10 # ✅
$ vitest /users/project/basic/foo.js:10 # ✅
$ vitest foo:10 # ❌
$ vitest ./basic/foo:10 # ❌
```

At the moment Vitest also doesn't support ranges:

```bash
$ vitest basic/foo.test.ts:10, basic/foo.test.ts:25 # ✅
$ vitest basic/foo.test.ts:10-25 # ❌
```

:::

### `vitest run`

Perform a single run without watch mode.

### `vitest watch`

Run all test suites but watch for changes and rerun tests when they change. Same as calling `vitest` without an argument. Will fallback to `vitest run` in CI or when stdin is not a TTY (non-interactive environment).

### `vitest dev`

Alias to `vitest watch`.

### `vitest related`

Run only tests that cover a list of source files. Works with static imports (e.g., `import('./index.js')` or `import index from './index.js`), but not the dynamic ones (e.g., `import(filepath)`). All files should be relative to root folder.

Useful to run with [`lint-staged`](https://github.com/okonet/lint-staged) or with your CI setup.

```bash
vitest related /src/index.ts /src/hello-world.js
```

`vitest related` cannot be used with [`--changed`](/config/changed) or `--since-last-run`. To run the tests affected by the files that git reports as changed, use `vitest run --changed`.

::: tip
Don't forget that Vitest runs with enabled watch mode by default. If you are using tools like `lint-staged`, you should also pass `--run` option, so that command can exit normally.

```js [.lintstagedrc.js]
export default {
  '*.{js,ts}': 'vitest related --run',
}
```

:::

### `vitest bench`

Run only [benchmark](/guide/features#benchmarking) tests, which compare performance results.

### `vitest init`

`vitest init <name>` sets up a part of the project:

```bash
vitest init browser # set up browser mode
vitest init agents # add instructions for coding agents
```

`vitest init browser` installs the packages and creates a config for [browser mode](/guide/browser/).

`vitest init agents` <Version>5.2.0</Version> adds a short block about Vitest to `AGENTS.md` in the current directory. The block lists the most useful commands and points to `agents-guide.md`, a guide in the `vitest` package that always matches the installed version. If there is a `CLAUDE.md` that doesn't mention `AGENTS.md`, the command imports it there.

Only the text between `<!-- BEGIN:vitest -->` and `<!-- END:vitest -->` is managed by Vitest. Run the command again to update it. Vitest never changes these files on its own.

### `vitest list`

`vitest list` command inherits all `vitest` options to print the list of all matching tests. This command ignores `reporters` option. By default, it will print the names of all tests that matched the file filter and name pattern:

```shell
vitest list filename.spec.ts -t="some-test"
```

```txt
describe > some-test
describe > some-test > test 1
describe > some-test > test 2
```

You can pass down `--json` flag to print tests in JSON format or save it in a separate file:

```bash
vitest list filename.spec.ts -t="some-test" --json=./file.json
```

If `--json` flag doesn't receive a value, it will output the JSON into stdout.

The path must end with `.json`. When printing to stdout, put file filters before the flag, otherwise the filter is treated as the output path and Vitest throws an error:

```bash
vitest list filename.spec.ts --json
```

You also can pass down `--filesOnly` flag to print the test files only:

```bash
vitest list --filesOnly
```

```txt
tests/test1.test.ts
tests/test2.test.ts
```

Since Vitest 5, `vitest list` [parses test files](/api/advanced/vitest#parsespecifications) statically instead of running them to collect tests. Pass `--no-static-parse` to run the files instead. Vitest parses test files with limited concurrency, defaulting to `os.availableParallelism()`. You can change it via the `--static-parse-concurrency` option.

### `vitest doctor`

`vitest doctor` measures how much faster the test suite would run under alternative configurations by running it under each of them. The candidates are picked based on the current config:

```bash
vitest doctor
```

```
Results (min of 3 runs each)

  baseline (pool: forks · isolate: true)  4.08s
  pool: 'threads'                         3.64s (-11%)
  pool: 'vmThreads'                       1.33s (-67%)
  isolate: false                          1.28s (-69%)

Recommendation: pool: 'vmThreads' (-67%)

  // vitest.config.ts
  import { defineConfig } from 'vitest/config'

  export default defineConfig({
    test: {
      pool: 'vmThreads', // measured -67% on this suite
    },
  })
```

The `isolate: false` candidate is additionally validated by running the suite twice with a shuffled file order: if any test depends on isolation, the candidate is reported as failed instead of recommended. When several candidates are close to the fastest, doctor prefers the one that keeps per-file isolation.

Doctor also probes lower [`maxWorkers`](/config/maxworkers) values on top of the winning configuration: every worker funnels its transform requests through the single main-thread Vite server, so past a certain count more workers make the run slower, not faster. Starting from half the current worker count, doctor keeps halving while the suite gets at least 5% faster, and includes the winning value in the recommendation.

Suites running a DOM or a custom environment are measured under both vm pools, `vmThreads` and `vmForks`: they amortize the environment creation cost by keeping one environment per worker while every file still gets a fresh VM context. `vmForks` uses child processes instead of worker threads: each child gets its own heap and garbage collector, so either pool can come out faster depending on the suite, and `vmForks` is the vm option for suites that cannot run in worker threads.

Projects running `jsdom` are also measured under `environment: 'happy-dom'` when the package is installed. The swap is applied per project; projects on other environments keep them. happy-dom implements the DOM differently than jsdom, so tests that depend on layout or navigation should be verified before adopting the swap. When the [fs module cache](/config/fsmodulecache) is off, doctor measures `fsModuleCache: true` after an untimed priming run that populates the cache, so the reported time is what repeated runs pay.

Every measurement runs the full suite, including browser projects: `isolate: false` also affects browser mode. Candidates that cannot affect browser projects (`pool`, `environment`, the fs module cache) are picked based on the node-side projects only.

Failing candidates are reported with an excerpt of their errors. If the suite fails under the current configuration, doctor aborts and shows the errors: it needs a passing baseline to compare against.

Short suites are measured multiple times and the best time is reported, so the comparison reflects a warm steady state. Doctor runs the full suite several times, so it takes a multiple of a normal run's time. See [Improving Performance](/guide/improving-performance) for the trade-offs behind every candidate.

Doctor measures and reports the baseline even when there are no candidates to compare. Configurations on a `vm` pool are additionally compared against `pool: 'threads'` with `isolate: false`, which also reuses workers but shares module state between files; a configuration already on one vm pool is still measured under the other.

### `vitest explain` <Version>5.2.0</Version> {#vitest-explain}

`vitest explain` shows how Vitest processes a test file or a source file: what it loads, how imports are resolved, and what makes it slow. It transforms the files, but doesn't run any tests.

```bash
vitest explain src/cart.ts --measure
```

<<< ./snippets/explain.ansi [Output]

In the table, `loads` is the number of modules behind the import. `removing saves` is the number of modules that are not loaded if you remove the import. It is lower when other files need the same modules.

You can pass several files. Every file has its own report, and findings with the same cause are listed at the top. Findings in [setup files](/config/setupfiles) are listed once per project at the end, because they affect every test file. If the file belongs to several [projects](/guide/projects), every project is reported separately. Use `--project` to select one. For a source file, Vitest reports every project unless [`experimental.recordDependencies`](/config/experimental#experimental-recorddependencies) is enabled, then only the projects with recorded tests that load the file are reported.

The files are exact paths, not filters. The command exits with code `1` if any file could not be explained. Findings don't change the exit code.

| Option           | Description                                                                          |
| ---------------- | ------------------------------------------------------------------------------------ |
| `--why <module>` | Print the shortest import chain from the file to this module or package              |
| `--code`         | Print the transformed code of the file                                               |
| `--json [path]`  | Print the report as JSON, or write it to a `.json` file. The report is not shortened |
| `--measure`      | Import a test file to measure how long modules take to load                          |
| `--test <path>`  | The test file to measure with. Enables `--measure`                                   |

| Finding               | Description                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `transform-failed`    | A module that is always imported could not be transformed                                                             |
| `barrel-import`       | A file with re-exports loads many modules that are not used                                                           |
| `setup-imports`       | Setup files load many modules before every test file                                                                  |
| `inlined-package`     | A dependency with many files is transformed instead of being loaded by Node.js                                        |
| `duplicate-package`   | A dependency is loaded from several directories                                                                       |
| `circular-import`     | The file imports itself through other modules                                                                         |
| `slow-module`         | A module takes longer to load than [`importDurations.thresholds.warn`](/config/importdurations). Requires `--measure` |
| `mock-unresolved`     | The path in `vi.mock` doesn't exist. TypeScript reports it if you use [`vi.mock(import('./path'))`](/api/vi#vi-mock)  |
| `mock-unused`         | No loaded module imports the mocked module                                                                            |
| `mock-loads-original` | `vi.mock` without a factory loads many modules to automock the original                                               |

With `--measure`, Vitest imports a test file that loads the explained file and reports how long every import takes. The code at the top level of the test file, setup files and [global setup](/config/globalsetup) run, but the tests don't. A test file is measured by importing itself. For a source file, Vitest looks for a test file in every project, which transforms all test files and their imports. Pass `--test` to skip the search:

```bash
vitest explain src/cart.ts --test src/cart.test.ts
```

The time is measured once and doesn't include transforms, so small differences between runs are expected. If the file could not be measured, the report says why and the command exits with code `1`. Browser mode is not supported.

Imports with a computed path and imports inside external dependencies are not visible to Vitest, so they are not part of the report. In [browser mode](/guide/browser/), imports are resolved on the server, and the browser can load different files.

## Shell Autocompletions

Vitest provides shell autocompletions for commands, options, and option values powered by [`@bomb.sh/tab`](https://github.com/bombshell-dev/tab).

### Setup

For permanent setup in zsh, add this to your `~/.zshrc`:

```bash
# Add to ~/.zshrc for permanent autocompletions (same can be done for other shells)
source <(vitest complete zsh)
```

### Package Manager Integration

`@bomb.sh/tab` integrates with [package managers](https://github.com/bombshell-dev/tab?tab=readme-ov-file#package-manager-completions). Autocompletions work when running vitest directly:

::: code-group

```bash [npm]
npm vitest <Tab>
```

```bash [npm]
npm exec vitest <Tab>
```

```bash [pnpm]
pnpm vitest <Tab>
```

```bash [yarn]
yarn vitest <Tab>
```

```bash [bun]
bun vitest <Tab>
```

:::

For package manager autocompletions, you should install [tab's package manager completions](https://github.com/bombshell-dev/tab?tab=readme-ov-file#package-manager-completions) separately.

## Options

::: tip
Vitest supports both camel case and kebab case for [CLI arguments](https://github.com/cacjs/cac#dot-nested-options). For example, `--passWithNoTests` and `--pass-with-no-tests` will both work (`--no-color` and `--inspect-brk` are the exceptions).

Vitest also supports different ways of specifying the value: `--reporter dot` and `--reporter=dot` are both valid.

If option supports an array of values, you need to pass the option multiple times:

```
vitest --reporter=dot --reporter=default
```

Boolean options can be negated with `no-` prefix. Specifying the value as `false` also works:

```
vitest --no-api
vitest --api=false
```

:::

<!--@include: ./cli-generated.md-->

### shard

- **Type:** `string`
- **Default:** disabled

Test suite shard to execute in a format of `<index>`/`<count>`, where

- `count` is a positive integer, count of divided parts
- `index` is a positive integer, index of divided part

This command will divide all tests into `count` equal parts, and will run only those that happen to be in an `index` part. For example, to split your tests suite into three parts, use this:

```sh
vitest run --shard=1/3
vitest run --shard=2/3
vitest run --shard=3/3
```

:::warning
You cannot use this option with `--watch` enabled (enabled in dev by default).
:::

::: tip
If `--reporter=blob` is used without an output file, the default path will include the current shard config and blob label from `VITEST_BLOB_LABEL` or the blob reporter `label` option to avoid collisions with other Vitest processes.
:::

### merge-reports

- **Type:** `boolean | string`

Merges every blob report located in the specified folder (`.vitest/blob/` by default). You can use any reporters with this command (except [`blob`](/guide/reporters#blob-reporter)):

```sh
vitest --merge-reports --reporter=junit
```

### since-last-run <Version type="experimental">5.1.0</Version> {#since-last-run}

- **Type:** `boolean`
- **Default:** `false`

Run only the tests whose dependencies were modified since the last run of the test. A test is selected when one of the files it loaded during its last run has a newer modification time than that run, or was deleted. A test that never ran with this flag has no record and always runs. A test file that failed in its last run also runs, until it passes, because the cause of a failure can be outside the recorded files, for example an environment variable or a server that was down.

```sh
vitest run --since-last-run
```

The flag enables [`changed`](/config/changed), [`experimental.recordDependencies`](/config/experimental#experimental-recorddependencies) and the `mtime` [provider](/config/experimental#experimental-vcsprovider). Every run with this flag updates the records of the tests it ran, so the next run selects only the tests affected by changes made in between. To run every test again, run Vitest without the flag, or delete the cache with [`--clearCache`](#clearcache).

The flag requires [`cache`](/config/cache). Vitest throws an error if the cache is disabled.

::: warning
The modification time comes from the file system. A `git checkout` or an unpacked archive that sets old modification times is not detected. Files that a test did not load during its last run, for example a new `.env` file or a new `__mocks__` file, are not detected either. See [`experimental.recordDependencies`](/config/experimental#experimental-recorddependencies) for the full list of recorded files.
:::

See [Running Only Affected Tests](/guide/recipes/affected-tests) for a comparison with `--changed`.

### last-failed

- **Type:** `boolean`
- **Default:** `false`

Run only the tests that failed in the last run. Vitest reads the failures from the [results cache](/config/cache) and skips every other test file and test:

```sh
vitest run --last-failed
```

A test file runs completely if it failed outside of a test, for example in a `beforeAll` hook or during collection. Vitest selects the tests by their full names, so a renamed test does not run until the file runs again without the flag. If no test failed in the last run, Vitest prints `No failed tests found` and exits with code 1 unless [`--passWithNoTests`](/config/passwithnotests) is set.

The flag can be combined with other filters. For example, `vitest run --last-failed -t login` runs only the failed tests whose names match `login`. In watch mode, only the first run is limited to the failed tests.

The run uses the [seed](/config/seed) of the run in which the tests failed, so a failure that depends on the seed fails again.

### replay-seed <Version>5.2.0</Version> {#replay-seed}

- **Type:** `string`

Runs each selected test once with this seed of [`context.random`](/api/random) and [`vi.useFakeRandom`](/api/vi#vi-usefakerandom). The seed has 16 hexadecimal digits. If a test fails, Vitest prints the seed and a command with this flag:

```sh
vitest run src/raft.test.ts -t '^log entries are never lost$' --seed 158412337095872 --replay-seed 3fa2c9e1b07d5a44
```

::: warning
Note that `replay-seed` is the seed of a single test, not a global `seed`.

Use it together with the [`--seed`](/config/seed) of the failed run, because values outside the test, for example in `beforeAll` hooks, come from it. A test with [`repeats`](/api/test#repeats) runs only once. See [Seeded Tests](/guide/seeded-tests/failed-seeds#replay-a-seed).
:::

After [shrinking](/guide/seeded-tests/shrinking), the replay command has the seed and the [tape](/guide/seeded-tests/kept-seeds#seeds) of the shrunk input: `--replay-seed <seed>:<tape>`. The test then runs the shrunk input once, and does not shrink it again. If the test reads more random values than the tape has, the rest come from the seed.
