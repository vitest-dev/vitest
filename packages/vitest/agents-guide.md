# Vitest guide for agents

This guide matches the installed version of Vitest. Run the commands with the package manager of the project, for example `npx vitest` or `pnpm vitest`.

## Run tests

```bash
vitest run                              # run every test once
vitest run src/cart.test.ts             # run test files that have this text in their path
vitest run src/cart.test.ts:12          # run the test on this line
vitest run -t "adds an item"            # run tests with a matching name
vitest related src/cart.ts --run        # run the tests that import this source file
vitest run --changed                    # run tests affected by uncommitted changes
vitest run --lastFailed                 # run the tests that failed in the last run
vitest list src/cart.test.ts            # print tests without running them
```

- Always use `run` or `--run`. Other commands can start watch mode and never exit.
- After you change a source file, `vitest related` is faster than running every test.
- `vitest run --project <name>` runs a single project if the config defines several.

## Find out what is wrong

```bash
vitest explain src/cart.test.ts                     # what a file loads and what is wrong with it
vitest explain src/cart.ts --measure                # how long its imports take to load
vitest explain src/cart.test.ts --why lodash        # why a module is loaded
vitest explain src/cart.test.ts --code              # the code after Vite plugins
vitest doctor                                       # find a faster config, runs all tests many times
```

- If a test file is slow to start, run `vitest explain --measure` before you change the config.
- If an import, an alias or a mock doesn't work as expected, run `vitest explain` on the test file.

## Write tests

- Vitest is not Jest: use `vi.fn()`, `vi.spyOn()` and `vi.mock()` instead of the `jest` object.
- Import the API from `vitest`, unless the config has `globals: true`:

  ```ts
  import { expect, test, vi } from 'vitest'
  ```

- Tests run in Node.js by default. If a test needs `document` or `window`, check `environment` in the config, or add `// @vitest-environment jsdom` at the top of the file. The environment has to be installed.
- Prefer real modules to mocks. If you need a mock, pass down `import()`, so TypeScript checks the path and the types:

  ```ts
  vi.mock(import('./api'), async (importOriginal) => ({
    ...(await importOriginal()),
    load: vi.fn(),
  }))
  ```

- `vi.mock` is moved to the top of the file. Define the variables that its factory uses with `vi.hoisted`.
- A mock replaces what other files import. It doesn't change calls inside the mocked file itself.
- With `vi.useFakeTimers()`, timers don't run on their own. Run them with `await vi.advanceTimersByTimeAsync(ms)`, and call `vi.useRealTimers()` after the test.
- Before you update snapshots with `vitest run -u`, check that every change is expected.

## Documentation

Add `.md` to the address of any page on https://vitest.dev to read it as Markdown. The list of pages is at https://vitest.dev/llms.txt.

- Command line: https://vitest.dev/guide/cli.md
- Common errors: https://vitest.dev/guide/common-errors.md
- Mocking: https://vitest.dev/guide/mocking.md
- `expect`: https://vitest.dev/api/expect.md
- `vi`: https://vitest.dev/api/vi.md
- Performance: https://vitest.dev/guide/improving-performance.md
- Migration from Jest: https://vitest.dev/guide/migration/jest.md
