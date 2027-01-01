import type { WorkerRequest, WorkerResponse } from '../../node/pools/types'
import type { MetaEnv, WorkerSetupContext } from '../../types/worker'
import type { FileSpecification } from '../runner/types'
import type { VitestWorker } from './types'
// default import: `flushCompileCache` only exists since Node 22.10, a named
// import would fail to link on older versions
import Module from 'node:module'
import { measureMemory } from 'node:vm'
import { serializeError } from '@vitest/utils/error'
import { disableDefaultColors } from 'tinyrainbow'
import { Traces } from '../../utils/traces'
import * as listeners from '../listeners'
import { createRuntimeRpc } from '../rpc'
import * as entrypoint from '../worker'

function createImportMetaEnvProxy(): MetaEnv {
  const booleanKeys = ['DEV', 'PROD', 'SSR']
  return new Proxy(process.env, {
    get(_, key) {
      if (typeof key !== 'string') {
        return undefined
      }
      if (booleanKeys.includes(key)) {
        return !!process.env[key]
      }
      return process.env[key]
    },
    set(_, key, value) {
      if (typeof key !== 'string') {
        return true
      }
      if (booleanKeys.includes(key)) {
        process.env[key] = value ? '1' : ''
      } else {
        process.env[key] = value
      }
      return true
    },
  }) as MetaEnv
}

const importMetaEnvProxy = createImportMetaEnvProxy()

interface Options extends VitestWorker {
  teardown?: () => void
}

const __vitest_worker_response__ = true
const memoryUsage = process.memoryUsage.bind(process)
const processListenerCount = process.listenerCount.bind(process)
let reportMemory = false
let memoryLimit: number | null = null
// The previous file's GC left at most half of memoryLimit free.
let lowHeadroomAfterGc = false

async function getUsedMemory(): Promise<number | undefined> {
  if (!reportMemory) {
    return undefined
  }
  const usedMemory = memoryUsage().heapUsed
  const previousGcLeftLowHeadroom = lowHeadroomAfterGc
  lowHeadroomAfterGc = false
  // If the previous GC left at most half the limit free and the heap is over it
  // again, skip the GC so the pool recycles the worker instead of collecting
  // after every file.
  if (!memoryLimit || usedMemory < memoryLimit || previousGcLeftLowHeadroom) {
    return usedMemory
  }
  // The finished file's context may still be on the heap.
  try {
    await collectGarbage()
  } catch {
    return usedMemory
  }
  const heapUsed = memoryUsage().heapUsed
  lowHeadroomAfterGc = heapUsed * 2 >= memoryLimit
  return heapUsed
}

// An eager memory measurement runs a full GC of this isolate without exposing
// `gc`, so no process-wide V8 flag changes while other vmThreads workers run.
// Node warns once per worker that `vm.measureMemory` is experimental.
function collectGarbage(): Promise<unknown> {
  const emitWarning = process.emitWarning
  process.emitWarning = () => {}
  try {
    return measureMemory({ execution: 'eager' })
  } finally {
    process.emitWarning = emitWarning
  }
}

const streams = [
  { write: process.stdout.write.bind(process.stdout) },
  { write: process.stderr.write.bind(process.stderr) },
]

// In worker threads stdio is proxied to the parent over a MessagePort with a
// backpressure protocol: a chunk stays buffered inside the worker until the
// parent acks the previous one. The pool starts `runner.stop()` as soon as it
// receives `testfileFinished`, and `thread.terminate()` halts the worker before
// buffered chunks are ever posted, losing output. An empty write's callback
// only fires after every previously buffered chunk has been acked, so awaiting
// it before signaling completion guarantees the output reached the parent.
// A cheap no-op for forks, where stdio goes through OS pipes.
function flushStdio(): Promise<unknown> {
  const flush = (stream: (typeof streams)[number]) =>
    new Promise((resolve) => {
      try {
        stream.write('', () => resolve(undefined))
      } catch {
        resolve(undefined)
      }
    })
  return Promise.all(streams.map((stream) => flush(stream)))
}

let traces!: Traces

function flushCompileCache() {
  try {
    Module.flushCompileCache?.()
  } catch {}
}

/** @experimental */
export function init(worker: Options): void {
  // the pool sets these only for Node to enable the compile cache on startup
  const compileCacheMode = process.env.VITEST_INTERNAL_COMPILE_CACHE
  const processChannel = compileCacheMode === 'read' ? process.channel : undefined
  if (compileCacheMode) {
    delete process.env.NODE_COMPILE_CACHE
    delete process.env.NODE_COMPILE_CACHE_READONLY
    delete process.env.VITEST_INTERNAL_COMPILE_CACHE
  }

  let runPromise: Promise<unknown> | undefined
  let isRunning = false
  let workerTeardown: (() => Promise<unknown>) | undefined | void
  let setupContext!: WorkerSetupContext
  let poolId!: number

  worker.on(onMessage)
  if (worker.onModuleRunner) {
    listeners.onModuleRunner(worker.onModuleRunner)
  }

  function send(response: WorkerResponse) {
    worker.post(worker.serialize ? worker.serialize(response) : response)
  }

  async function onMessage(rawMessage: unknown) {
    const message: WorkerRequest = worker.deserialize ? worker.deserialize(rawMessage) : rawMessage

    if (message?.__vitest_worker_request__ !== true) {
      return
    }

    switch (message.type) {
      case 'start': {
        process.env.VITEST_POOL_ID = String(message.poolId)
        process.env.VITEST_WORKER_ID = String(message.workerId)
        reportMemory = message.options.reportMemory
        memoryLimit = message.options.memoryLimit ?? null
        lowHeadroomAfterGc = false
        poolId = message.poolId

        if (message.context.config.disableColors) {
          disableDefaultColors()
        }

        traces ??= await new Traces({
          enabled: message.traces.enabled,
          sdkPath: message.traces.sdkPath,
        }).waitInit()

        const { environment, config, pool } = message.context
        const context = traces.getContextFromCarrier(message.traces.otelCarrier)

        // record telemetry as part of "start"
        traces.recordInitSpan(context)

        try {
          const rpc = createRuntimeRpc(worker)
          setupContext = {
            environment,
            config,
            pool,
            rpc,
            metaEnv: importMetaEnvProxy,
            projectName: config.name || '',
            traces,
          }
          workerTeardown = await traces.$('vitest.runtime.setup', { context }, () =>
            worker.setup?.(setupContext),
          )

          send({ type: 'started', __vitest_worker_response__ })

          if (compileCacheMode === 'write') {
            flushCompileCache()
          }
        } catch (error) {
          send({ type: 'started', __vitest_worker_response__, error: serializeError(error) })
        }

        break
      }

      case 'run': {
        // Prevent concurrent execution if worker is already running
        if (isRunning) {
          send({
            type: 'testfileFinished',
            __vitest_worker_response__,
            error: serializeError(new Error('[vitest-worker]: Worker is already running tests')),
          })
          return
        }

        try {
          process.env.VITEST_WORKER_ID = String(message.context.workerId)
        } catch (error) {
          return send({
            type: 'testfileFinished',
            __vitest_worker_response__,
            error: serializeError(error),
            usedMemory: await getUsedMemory(),
          })
        }

        isRunning = true

        try {
          const tracesContext = traces.getContextFromCarrier(message.otelCarrier)
          runPromise = traces.$(
            'vitest.runtime.run',
            {
              context: tracesContext,
              attributes: {
                'vitest.worker.specifications': traces.isEnabled()
                  ? getFilesWithLocations(message.context.files)
                  : [],
                'vitest.worker.id': message.context.workerId,
              },
            },
            () =>
              entrypoint
                .run({ ...setupContext, ...message.context, concurrencyId: poolId }, worker, traces)
                .catch((error) => serializeError(error)),
          )
          const error = await runPromise

          await flushStdio()

          send({
            type: 'testfileFinished',
            __vitest_worker_response__,
            error,
            usedMemory: await getUsedMemory(),
          })
        } finally {
          runPromise = undefined
          isRunning = false
        }

        break
      }

      case 'collect': {
        // Prevent concurrent execution if worker is already running
        if (isRunning) {
          send({
            type: 'testfileFinished',
            __vitest_worker_response__,
            error: serializeError(new Error('[vitest-worker]: Worker is already running tests')),
          })
          return
        }

        try {
          process.env.VITEST_WORKER_ID = String(message.context.workerId)
        } catch (error) {
          return send({
            type: 'testfileFinished',
            __vitest_worker_response__,
            error: serializeError(error),
            usedMemory: await getUsedMemory(),
          })
        }

        isRunning = true

        try {
          const tracesContext = traces.getContextFromCarrier(message.otelCarrier)
          runPromise = traces.$(
            'vitest.runtime.collect',
            {
              context: tracesContext,
              attributes: {
                'vitest.worker.specifications': traces.isEnabled()
                  ? getFilesWithLocations(message.context.files)
                  : [],
                'vitest.worker.id': message.context.workerId,
              },
            },
            () =>
              entrypoint
                .collect(
                  { ...setupContext, ...message.context, concurrencyId: poolId },
                  worker,
                  traces,
                )
                .catch((error) => serializeError(error)),
          )
          const error = await runPromise

          await flushStdio()

          send({
            type: 'testfileFinished',
            __vitest_worker_response__,
            error,
            usedMemory: await getUsedMemory(),
          })
        } finally {
          runPromise = undefined
          isRunning = false
        }

        break
      }

      case 'stop': {
        await runPromise

        // Persist this worker's compile cache before the parent tears the
        // worker down — forks are SIGTERM'd and never reach Node's exit-time
        // flush, so without this the cache stays write-only for them. Runs
        // even when teardown throws (the compiled modules are still worth
        // persisting).
        const persistCompileCache = () => {
          if (compileCacheMode === 'read') {
            // Node writes the cache on a natural exit, so stay alive until killed
            // by Vitest pool in the main thread
            try {
              if (!processListenerCount('SIGTERM')) {
                processChannel?.ref()
              }
            } catch {}
          } else if (compileCacheMode !== 'readonly') {
            flushCompileCache()
          }
        }

        try {
          const context = traces.getContextFromCarrier(message.otelCarrier)

          const error = await traces.$('vitest.runtime.teardown', { context }, async () => {
            const error = await entrypoint.teardown().catch((error) => serializeError(error))
            await workerTeardown?.()
            return error
          })

          await traces.finish()

          persistCompileCache()

          await flushStdio()

          send({ type: 'stopped', error, __vitest_worker_response__ })
        } catch (error) {
          persistCompileCache()

          await flushStdio()

          send({ type: 'stopped', error: serializeError(error), __vitest_worker_response__ })
        }

        worker.teardown?.()

        break
      }
    }
  }
}

function getFilesWithLocations(files: FileSpecification[]): string[] {
  return files.flatMap((file) => {
    if (!file.testLocations) {
      return file.filepath
    }
    return file.testLocations.map((location) => {
      return `${file}:${location}`
    })
  })
}
