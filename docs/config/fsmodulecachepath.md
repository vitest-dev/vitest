---
title: fsModuleCachePath | Config
outline: deep
---

# fsModuleCachePath <Version>5.0.0</Version>

- **Type:** `string`
- **Default:** `'node_modules/.vitest-cache'` (resolved from the workspace root)
- **CLI:** `--fsModuleCachePath=<path>`

Directory where the [`fsModuleCache`](/config/fsmodulecache) is stored.

This can be set per project; projects that don't override it fall back to the root's cache directory.

By default Vitest stores the cache inside `node_modules` at the workspace root. Packages with different lockfiles can share one cache directory: Vitest keeps a [separate folder](/config/fsmodulecache) inside it for every lockfile.

If the config and the CLI do not set this option, Vitest reads it from the `VITEST_FS_MODULE_CACHE_PATH` environment variable. A relative path is resolved from the [root](/config/root).

```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    fsModuleCache: true,
    fsModuleCachePath: 'node_modules/.vitest-cache',
  },
})
```
