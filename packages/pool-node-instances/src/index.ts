import type { PoolOptions, PoolRunnerInitializer, PoolWorker } from 'vitest/node'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { parseMemoryLimit } from './memory-limit.ts'
import { needsForks } from './node-options.ts'
import { NodeInstancesPoolWorker, needsInspector } from './pool.ts'
import { detect, isAtLeast } from './support.ts'

export interface NodeInstancesOptions {
  /**
   * What to do if the pool cannot run: Node.js older than v26.11.0, Vitest
   * older than v4.0.10, or no native addon for this platform.
   * - `'forks'`: print a warning and use the `forks` pool.
   * - `'error'`: throw an error.
   * @default 'forks'
   */
  fallback?: 'forks' | 'error'
  /**
   * Start the child processes from a startup snapshot that has the Node.js
   * built-in modules that Vitest uses. The pool builds the snapshot on the
   * first run and caches it in the temporary directory.
   * @default true
   */
  snapshot?: boolean
  /**
   * A child process runs many test files, one after another. When its
   * memory (RSS) after a test file is above this limit, the pool stops it and
   * starts a new one. Bytes (at least `1`), or a percentage of the available
   * memory (the system memory, or `process.constrainedMemory()` if it is
   * lower) such as `'10%'`. Apart from this limit, the pool also stops a
   * child process when its JavaScript heap, with garbage that the GC did not
   * collect yet, uses more than half of the heap limit of V8
   * (`heap_size_limit`).
   * @default the system memory, or the memory limit that Node.js reports for
   * the process (`process.constrainedMemory()`) if it is lower (half of it in
   * watch mode), divided by the number of workers
   */
  memoryLimit?: number | string
  /**
   * Create each test file's environment with a V8 inspector, so that tests
   * can use `node:inspector`. The pool always does this for coverage with the
   * `v8` provider. Like that coverage, it turns off the V8 compilation cache,
   * so the run is slower.
   * @default false
   */
  inspector?: boolean
  /**
   * Share the resolved modules in `node_modules` between the test files of a
   * child process. With `false`, Node.js resolves every module, as in a fork,
   * and the run is slower. Set it to `false` if a test changes how a
   * `require()` call from `node_modules` resolves, for example with
   * `module.paths`.
   * @default true
   */
  resolveCache?: boolean
}

const require = createRequire(import.meta.url)

// Vitest before v4.0.10 sends v8.serialize() buffers to a fork, and this
// pool sends objects (vitest-dev/vitest#8999).
const MINIMUM_VITEST = [4, 0, 10]

let warned = false
let warnedVitest = false

/**
 * A Vitest pool that isolates every test file like the `forks` pool: each
 * file runs in a new Node.js environment, in child processes that the pool
 * reuses.
 */
export function nodeInstances(options: NodeInstancesOptions = {}): PoolRunnerInitializer {
  const memoryLimit = parseMemoryLimit(options.memoryLimit)
  const support = detect()
  if ('reason' in support) {
    const message = `[@vitest/pool-node-instances] ${support.reason}.`
    if (options.fallback === 'error') {
      throw new Error(message)
    }
    if (!warned && process.env.VITEST_POOL_NODE_INSTANCES !== '0') {
      warned = true
      console.warn(`${message} Using the "forks" pool instead.`)
    }
    // Vitest uses its built-in pool for the name "forks", and does not call
    // createPoolWorker().
    return {
      name: 'forks',
      createPoolWorker: () => {
        throw new Error('[@vitest/pool-node-instances] Vitest runs the "forks" pool itself.')
      },
    }
  }
  const context = {
    addon: support.addon,
    snapshot: options.snapshot ?? true,
    memoryLimit,
    inspector: options.inspector ?? false,
    resolveCache: options.resolveCache ?? true,
  }
  return {
    name: 'node-instances',
    createPoolWorker: (poolOptions) => {
      const { version } = poolOptions.project.vitest
      if (!isAtLeast(version, MINIMUM_VITEST)) {
        const message = `[@vitest/pool-node-instances] Vitest v${MINIMUM_VITEST.join('.')} or later is required (current: v${version}).`
        if (options.fallback === 'error') {
          throw new Error(message)
        }
        if (!warnedVitest) {
          warnedVitest = true
          console.warn(`${message} Using the "forks" pool instead.`)
        }
        return createForksPoolWorker(poolOptions)
      }
      // Debugger sessions, --no-node-snapshot, --process-timeout, and an
      // explicit --compilation-cache with V8 inspector need one child process
      // per test file.
      if (needsForks(poolOptions, needsInspector(poolOptions, context))) {
        return createForksPoolWorker(poolOptions)
      }
      return new NodeInstancesPoolWorker(poolOptions, context)
    },
  }
}

// Take the forks worker from the Vitest that runs, which has already loaded
// it.
function createForksPoolWorker(poolOptions: PoolOptions): PoolWorker {
  const { ForksPoolWorker } = require(
    join(poolOptions.distPath, 'node.js'),
  ) as typeof import('vitest/node')
  const worker = new ForksPoolWorker(poolOptions)
  Object.defineProperty(worker, 'name', { value: 'node-instances' })
  return worker
}
