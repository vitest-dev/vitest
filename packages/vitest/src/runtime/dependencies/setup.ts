import type { SerializedConfig } from '../config'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'
import { resolve } from 'pathe'
import { DependencyRecorder } from './recorder'

let recorder: DependencyRecorder | undefined

export async function setupDependencyRecorder(
  config: SerializedConfig,
): Promise<DependencyRecorder | undefined> {
  const options = config.experimental.recordDependencies
  if (!options || recorder) {
    return recorder
  }
  recorder = new DependencyRecorder({
    resolvePath: (path) => resolve(typeof path === 'string' ? path : fileURLToPath(path)),
    moduleScope: config.isolate ? undefined : new AsyncLocalStorage<string>(),
  })
  if (options.fs) {
    const { trackFileSystem } = await import('./fs')
    trackFileSystem(recorder, options.roots, config.experimental.viteModuleRunner === false)
  }
  if (options.childProcess) {
    const { trackChildProcesses } = await import('./childProcess')
    trackChildProcesses(recorder, options.roots)
  }
  if (options.workerThreads) {
    const { trackWorkerThreads } = await import('./workerThreads')
    trackWorkerThreads(recorder)
  }
  return recorder
}
