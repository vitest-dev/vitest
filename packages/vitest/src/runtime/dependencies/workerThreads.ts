import type { DependencyRecorder } from './recorder'
import { syncBuiltinESMExports } from 'node:module'
import workerThreads from 'node:worker_threads'

/**
 * A worker has its own copy of `node:fs`, so the files that it reads are unknown
 * and a test that starts one depends on any file.
 */
export function trackWorkerThreads(recorder: DependencyRecorder): void {
  const OriginalWorker = workerThreads.Worker
  const Worker: typeof OriginalWorker = new Proxy(OriginalWorker, {
    construct(target, args, newTarget) {
      recorder.recordAnyFile()
      return Reflect.construct(target, args, newTarget === Worker ? target : newTarget)
    },
  })
  workerThreads.Worker = Worker
  syncBuiltinESMExports()
}
