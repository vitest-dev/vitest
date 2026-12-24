import type { PoolOptions, PoolRunnerInitializer, PoolWorker } from 'vitest/node'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { findUnsupportedFlag, isDebugging } from './node-options.ts'
import { NodeInstancesPoolWorker, usesInspectorCoverage } from './pool.ts'
import { detect } from './support.ts'

const require = createRequire(import.meta.url)

/**
 * A Vitest pool that isolates every test file like the `forks` pool: each
 * file runs in a new Node.js environment, in child processes that the pool
 * reuses.
 */
export function nodeInstances(): PoolRunnerInitializer {
  const support = detect()
  if ('reason' in support) {
    throw new Error(`[@vitest/pool-node-instances] ${support.reason}.`)
  }
  const context = {
    addon: support.addon,
  }
  // Cache the error per execArgv array (created once per project per run) so
  // Vitest's error Set reports an unsupported flag once instead of once per file.
  const unsupportedErrors = new WeakMap<string[], { flag: string; error: Error }>()
  return {
    name: 'node-instances',
    createPoolWorker: (poolOptions) => {
      // Debugger sessions have no connection inside a nested node::Environment,
      // so run debug sessions in forks without requiring --pool=forks.
      if (isDebugging(poolOptions)) {
        return createForksPoolWorker(poolOptions)
      }
      const unsupportedFlag = findUnsupportedFlag(poolOptions, usesInspectorCoverage(poolOptions))
      if (unsupportedFlag) {
        let cached = unsupportedErrors.get(poolOptions.execArgv)
        if (!cached || cached.flag !== unsupportedFlag) {
          cached = {
            flag: unsupportedFlag,
            error: new Error(
              `[@vitest/pool-node-instances] "${unsupportedFlag}" is not supported by the node-instances pool. Use the "forks" pool instead.`,
            ),
          }
          unsupportedErrors.set(poolOptions.execArgv, cached)
        }
        throw cached.error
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
