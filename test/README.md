Tests are split by categories. Default categories are:

## unit

These tests are running in different pools with a single config file. If you just need to test a function call, you can place your test here.

This is the only test category that doesn't start new Vitest instance for every test.

## e2e

If you are testing a complex interaction, place your tests here.

- Config options go to `test/e2e/test/config/`.
- Vitest behaviour when file is created/updated/removed goes to `test/e2e/test/watch/`.
- Type-focused fixtures live under `test/e2e/dts/`.

## browser

If you are testing browser mode, add your tests here.

## ui

These are e2e tests for UI package. We are using `playwright` to test it.

---

All other categories just group tests by type.

## Node instances

The unit suite runs the tests that do not need a native addon. To run the native
tests after `pnpm build`, use Node.js 26.11 or a later 26.x release and a C++
toolchain that supports [node-gyp](https://github.com/nodejs/node-gyp#installation):

```sh
pnpm --filter @vitest/pool-node-instances build:native
pnpm -C test/pool-node-instances test:native
```

The [Node instances workflow](../.github/workflows/node-instances.yml) runs the
native suite on each target. It also checks that npm, pnpm, and Yarn can install
the packed pool without compiling it. The release workflow builds these addons
again from the release commit before it stages the packages.

## CI

Where each suite runs in [`ci.yml`](../.github/workflows/ci.yml), which is the source of truth:

| platform                      | unit | e2e | coverage | browser                                      |
| ----------------------------- | :--: | :-: | :------: | -------------------------------------------- |
| **ubuntu · node 22**          |      | ✅  |          |                                              |
| **ubuntu · node 24**          |  ✅  | ✅  |    ✅    | ✅ 2 shards (whole suite)                    |
| **ubuntu · node 26**          |  ✅  | ✅  |    ✅    |                                              |
| **windows · node 24**         |  ✅  | ✅  |    ✅    | ✅ runner isolated + 2 shards (excl. runner) |
| **macos · node 24**           |      | ✅  |          |                                              |
| **ubuntu · node 24 · vite 7** |      | ✅  |          | 🟡 runner only                               |

The unit column is `pnpm test:ci:unit`, which runs every test package other than e2e, coverage, and browser, including `test/unit` and `test/ui`.
