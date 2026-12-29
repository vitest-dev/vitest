---
title: isolate | Config
outline: deep
---

# isolate

- **Type:** `boolean`
- **Default:** `true`
- **CLI:** `--no-isolate`, `--isolate=false`

Run tests in an isolated environment. This option has no effect on `vmThreads` and `vmForks` pools.

Disabling this option might [improve performance](/guide/improving-performance) if your code doesn't rely on side effects (which is usually true for projects with `node` environment).

::: tip
You can disable isolation for specific test files by using Vitest workspaces and disabling isolation per project.
:::

## `@vitest-isolate` <Version>5.2.0</Version> {#vitest-isolate}

You can override `isolate` for individual test files with a `@vitest-isolate true` or `@vitest-isolate false` comment at the top of the file. Files with overridden isolation are queued after the other test files, so that they run back to back and can share workers with each other. The comment has no effect in `vmThreads` and `vmForks` pools.

::: warning
This is supported only in Node.js pools. The comment is ignored in [browser mode](/guide/browser/).
:::

When isolation is disabled, `// @vitest-isolate true` opts a file back into it. The file runs in a new worker that is terminated after the file finishes, so state it leaks does not reach other test files.

```ts
// @vitest-isolate true

import { test } from 'vitest'

test('mutates global state', () => {
  globalThis.counter = 1
})
```

When isolation is enabled, `// @vitest-isolate false` lets a file share its worker and module graph with other files that also opt out.

```ts
// @vitest-isolate false

import { test } from 'vitest'
```

This improves performance only when many files opt out, since the time is saved when the next file reuses a worker. A single file with `// @vitest-isolate false` has no other file to share its worker with, so it runs just like an isolated file.
