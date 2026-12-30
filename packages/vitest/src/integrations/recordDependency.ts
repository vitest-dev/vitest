import { getWorkerState } from '../runtime/utils'

/**
 * Records a file or a directory that the current test file depends on without importing it.
 * The test file runs with `--changed`, `vitest related` or `--since-last-run` when the file changes,
 * or when an entry is added to the directory or removed from it.
 *
 * Has no effect if `experimental.recordDependencies` is disabled.
 * @param path A file URL or a path. A relative path is resolved from `process.cwd()`, as in `node:fs`.
 * @experimental
 */
export function recordDependency(path: string | URL): void {
  getWorkerState().dependencyRecorder?.record(path)
}
