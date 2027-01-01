---
outline: deep
title: Test Dependencies
---

# Test Dependencies <Advanced /> <Version type="experimental">5.2.0</Version> <Experimental />

With [`experimental.recordDependencies`](/config/experimental#experimental-recorddependencies), Vitest records the files that every test file depends on, and uses the records to select tests for [`--changed`](/guide/cli#changed), [`vitest related`](/guide/cli#vitest-related) and [`--since-last-run`](/guide/cli#since-last-run).

Imported modules and files that tests read with `node:fs` are recorded automatically. Use `recordDependency` for files that Vitest cannot see, for example the ones that a program, a native addon, `node:sqlite` or `process.loadEnvFile` reads.

## `recordDependency` {#recorddependency}

```ts
function recordDependency(path: string | URL): void
```

Records a file or a directory that the current test file depends on. You can call it in a test, a helper or a [setup file](/config/setupfiles).

- If the path is a file, the test file runs again when the file changes or is deleted.
- If the path is a directory, the test file runs again when an entry is added to it or removed from it. A change inside of a file in the directory does not count.

A relative path is resolved from `process.cwd()`, the same as in `node:fs`. Files that do not exist when the run ends and files in `node_modules` are ignored.

The function does nothing if `recordDependencies` is disabled, or in [browser mode](/guide/browser/), which has no records.

### Tests that launch programs

By default, a test file that launches a program or starts a worker thread depends on every file, because Vitest does not know what they read. If you know it, disable [`childProcess`](/config/experimental#experimental-recorddependencies-childprocess) or [`workerThreads`](/config/experimental#experimental-recorddependencies-workerthreads) and record the files yourself:

::: code-group
```ts [format.test.ts]
import { execFileSync } from 'node:child_process'
import { recordDependency, test } from 'vitest'

test('formats the fixture', () => {
  const fixture = `${import.meta.dirname}/fixtures/data.json`
  recordDependency(fixture)
  execFileSync('my-formatter', [fixture])
})
```

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    experimental: {
      recordDependencies: { childProcess: false },
    },
  },
})
```
:::

::: warning
The option applies to every test file. After you disable it, a test that launches a program without calling `recordDependency` does not run when a file that the program reads changes.
:::

### Without isolation

If [`isolate`](/config/isolate) is disabled, test files in the same worker share modules. A call at the top level of a shared module applies to every test file that imports the module. Any other call applies only to the current test file, so do not cache a function that calls `recordDependency` between test files.
