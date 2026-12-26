# @vitest/pool-node-instances

[![NPM version](https://img.shields.io/npm/v/@vitest/pool-node-instances?color=a1b858&label=)](https://npmx.dev/package/@vitest/pool-node-instances)

Opt-in Vitest pool that reuses child processes and runs each isolated test file in a fresh Node.js environment.

## Usage

Install the same version of `@vitest/pool-node-instances` as `vitest`, then configure `test.pool` in your `vitest.config.ts` file:

```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    pool: 'node-instances',
  },
})
```

You can also pass `--pool=node-instances` on the command line.

This pool requires Node.js `^26.11.0`.

[GitHub](https://github.com/vitest-dev/vitest/tree/main/packages/pool-node-instances) | [Documentation](https://vitest.dev/config/pool#node-instances)
