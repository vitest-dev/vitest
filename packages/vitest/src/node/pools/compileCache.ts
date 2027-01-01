import type { TestProject } from '../project'

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)

export const supportsReadOnlyCompileCache: boolean =
  nodeMajor > 26 || (nodeMajor === 26 && nodeMinor >= 8)

type CompileCacheKey = string | TestProject
type CompileCacheMode = 'write' | 'read' | 'readonly'

const activeCacheWriters = new Set<CompileCacheKey>()

export function acquireCompileCache(
  workerName: string,
  env: Partial<NodeJS.ProcessEnv>,
  project: TestProject,
): { env: Partial<NodeJS.ProcessEnv>; release: () => void } {
  if (
    env.VITEST_INTERNAL_COMPILE_CACHE !== '1' ||
    !project.config.isolate ||
    workerName === 'vmForks' ||
    workerName === 'vmThreads'
  ) {
    return { env, release() {} }
  }

  const cacheKey: CompileCacheKey = env.NODE_COMPILE_CACHE || project
  if (activeCacheWriters.has(cacheKey)) {
    const mode: CompileCacheMode =
      supportsReadOnlyCompileCache && env.NODE_COMPILE_CACHE ? 'readonly' : 'read'
    return {
      env: {
        ...env,
        VITEST_INTERNAL_COMPILE_CACHE: mode,
        ...(mode === 'readonly' ? { NODE_COMPILE_CACHE_READONLY: '1' } : {}),
      },
      release() {},
    }
  }

  activeCacheWriters.add(cacheKey)
  let released = false
  return {
    env: {
      ...env,
      VITEST_INTERNAL_COMPILE_CACHE: 'write',
    },
    release: () => {
      if (!released) {
        released = true
        activeCacheWriters.delete(cacheKey)
      }
    },
  }
}
