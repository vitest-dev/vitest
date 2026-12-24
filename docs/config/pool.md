---
title: pool | Config
outline: deep
---

# pool

- **Type:** `'threads' | 'forks' | 'vmThreads' | 'vmForks' | 'node-instances' | PoolRunnerInitializer`
- **Default:** `'forks'`
- **CLI:** `--pool=threads`

Choose how Vitest runs test files. In a configuration file, you can also pass a [custom pool initializer](/guide/advanced/pool) instead of a built-in pool name.

## threads

Enable multi-threading. When using threads you are unable to use process related APIs such as `process.chdir()`. Changing `process.env.TZ` [does not affect the time zone](/guide/common-errors#time-zone-does-not-change-in-worker-threads) in a worker thread. Some libraries written in native languages, such as `Prisma`, `bcrypt` and `canvas`, have problems when running in multiple threads and run into segfaults. In these cases it is advised to use `forks` pool instead.

## forks

Similar as `threads` pool but uses `child_process` instead of `worker_threads`. Communication between tests and main process is not as fast as with `threads` pool. Process related APIs such as `process.chdir()` are available in `forks` pool.

## Node instances <Version>5.2.0</Version> {#node-instances}

If you have many short test files, try `'node-instances'` to reduce the cost of starting a process for each file. With the default [`isolate: true`](/config/isolate), each file gets a fresh Node.js environment with its own globals, module instances, and `process` object. Vitest reuses the child process and compiled code across files.

Install the same version of `@vitest/pool-node-instances` as `vitest` (or let Vitest prompt to install it when you run tests):

```sh
npm install -D @vitest/pool-node-instances
```

```ts twoslash [vitest.config.ts]
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    pool: 'node-instances',
  },
})
```

You can also enable it from the CLI with `--pool=node-instances`.

### Requirements

The package includes a native addon for Node.js 26.11.0 and later 26.x releases. It supports Linux (x64 and arm64, glibc and musl), macOS (x64 and arm64), and Windows (x64).

Vitest throws an error if the Node.js version is unsupported, the native addon cannot load, or an incompatible flag (such as `--no-node-snapshot` or `--process-timeout`) is set. Debug sessions (such as `--inspect` or VS Code debugging) automatically use `forks` so that the debugger can attach.

### Differences from forks

- Files can share a process ID, memory, and V8 flags. The pool restores the working directory, environment variables, and file creation mask between isolated files, and recycles a child process when its resident memory exceeds available memory divided by the worker count (halved in watch mode).
- Native addons must support multiple Node.js contexts and clean up when each environment ends. If an addon fails to register, leaks memory, or crashes on a later file, use `forks` for that [project](/guide/projects).
- A module in `--require` or `--import` also runs when the child process starts. Use [setup files](/config/setupfiles) for code that reads standard input. Use `afterAll` for cleanup because a file's `exit` and `beforeExit` listeners do not run when its environment ends.
- The pool caches dependency resolution and sources in `node_modules` and checks them again on the next run. If tests rewrite dependency files or mutate module resolution (such as `module.paths`) during a run, use `forks` for that [project](/guide/projects).
- Child processes start from a startup snapshot of Node.js built-in modules. If a test spawns a `worker_threads` `Worker` with a very small `resourceLimits.maxOldGenerationSizeMb` limit, use `forks` for that [project](/guide/projects).
- Environments are created without a V8 inspector unless coverage is enabled with a provider other than `istanbul` (such as `v8`). If a test uses `node:inspector` directly, use `forks` for that [project](/guide/projects).

## vmThreads

Run tests using [VM context](https://nodejs.org/api/vm.html) (inside a sandboxed environment) in a `threads` pool.

This makes tests run faster, but the VM module is unstable when running [ESM code](https://github.com/nodejs/node/issues/37648). Your tests will [leak memory](https://github.com/nodejs/node/issues/33439) - to battle that, workers are restarted when they exceed [`vmMemoryLimit`](/config/vmmemorylimit).

::: warning Worker recycling is expensive in `vmThreads`
Restarting a worker thread is not free: Node.js runs a full garbage collection over everything the worker accumulated before the thread can exit, and that work runs on a small pool of background threads shared by every worker in the process. When a large test suite hits [`vmMemoryLimit`](/config/vmmemorylimit) repeatedly, these teardowns pile up and also slow down the workers that are still running tests.

The `vmForks` pool recycles workers by letting the child process exit, and the operating system reclaims the memory. If your test suite is large enough to recycle workers, `vmForks` is usually noticeably faster than `vmThreads`, even though its communication with the main process is slower.
:::

On Node.js 24.9 and later, `require()` of an ES module is supported inside vm pools, mirroring [Node's own `require(esm)`](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require). Calling `require()` on an ES module whose graph contains top-level `await` throws `ERR_REQUIRE_ASYNC_MODULE` - use `await import()` for those files.

::: warning
Running code in a sandbox has some advantages (faster tests), but also comes with a number of disadvantages.

- The globals within native modules, such as (`fs`, `path`, etc), differ from the globals present in your test environment. As a result, any error thrown by these native modules will reference a different Error constructor compared to the one used in your code:

```ts
try {
  fs.writeFileSync('/does-not-exist')
}
catch (err) {
  console.log(err instanceof Error) // false
}
```

- Objects and arrays created by Node.js APIs and by the test environment come from outside of the sandbox too. This includes the result of `await response.json()` on a `Response` or a `Request`, `structuredClone()`, `path.parse()` and DOM methods like `element.getAttributeNames()`. Their prototype is not the `Object.prototype` or `Array.prototype` of your tests, so [`toStrictEqual`](/api/expect#tostrictequal) does not consider them equal to the same literal, and libraries that detect plain objects by their prototype treat them as class instances. If your tests depend on these values, run them in the `forks` or `threads` pool, or parse fetch responses inside the sandbox in a [setup file](/config/setupfiles):

```ts [vitest.setup.ts]
Response.prototype.json = async function () {
  return JSON.parse(await this.text())
}
Request.prototype.json = async function () {
  return JSON.parse(await this.text())
}
```

- Importing ES modules caches them indefinitely which introduces memory leaks if you have a lot of contexts (test files). There is no API in Node.js that clears that cache.
- Accessing globals [takes longer](https://github.com/nodejs/node/issues/31658) in a sandbox environment.

Please, be aware of these issues when using this option. Vitest team cannot fix any of the issues on our side.
:::

## vmForks

Similar as `vmThreads` pool but uses `child_process` instead of `worker_threads`. Communication between tests and the main process is not as fast as with `vmThreads` pool. Process related APIs such as `process.chdir()` are available in `vmForks` pool. Please be aware that this pool has the same pitfalls listed in `vmThreads`.

Unlike `vmThreads`, recycling a worker that exceeded [`vmMemoryLimit`](/config/vmmemorylimit) only requires the child process to exit, so it is much cheaper. On large test suites that recycle workers regularly, prefer `vmForks` over `vmThreads`.
