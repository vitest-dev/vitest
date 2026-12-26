import type { Span } from '@opentelemetry/api'
import type { ContextTestEnvironment } from '../../types/worker'
import type { Logger } from '../logger'
import type { TestProject } from '../project'
import type { StateManager } from '../state'
import type { PoolOptions, PoolTask, WorkerResponse } from './types'
import { PoolRunner } from './poolRunner'
import { stopWatchdog } from './watchdog'
import { ForksPoolWorker } from './workers/forksWorker'
import { ThreadsPoolWorker } from './workers/threadsWorker'
import { TypecheckPoolWorker } from './workers/typecheckWorker'
import { VmForksPoolWorker } from './workers/vmForksWorker'
import { VmThreadsPoolWorker } from './workers/vmThreadsWorker'

const WORKER_START_TIMEOUT = 90_000

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)

export const supportsReadOnlyCompileCache: boolean =
  nodeMajor > 26 || (nodeMajor === 26 && nodeMinor >= 8)

type CompileCacheKey = string | TestProject
type CompileCacheMode = 'write' | 'read' | 'readonly'

interface Options {
  distPath: string
  teardownTimeout: number
  state: StateManager
}

interface QueuedTask {
  task: PoolTask
  resolver: ReturnType<typeof withResolvers>
  method: 'run' | 'collect'
}

interface ActiveTask extends QueuedTask {
  cancelTask: (options?: { force: boolean }) => Promise<void>
}

export class Pool {
  private maxWorkers: number = 0
  private workerIds = new Map<number, boolean>()

  private queue: QueuedTask[] = []
  private activeTasks: ActiveTask[] = []
  private sharedRunners: PoolRunner[] = []
  private exitPromises: Promise<void>[] = []
  private _isCancelling: boolean = false
  private activeCacheWriters = new Set<CompileCacheKey>()

  constructor(
    private options: Options,
    private logger: Logger,
  ) {}

  setMaxWorkers(maxWorkers: number): void {
    this.maxWorkers = maxWorkers

    this.workerIds = new Map(
      Array.from({ length: maxWorkers })
        .fill(0)
        .map((_, i) => [i + 1, true]),
    )
  }

  async run(task: PoolTask, method: 'run' | 'collect'): Promise<void> {
    // Prevent new tasks from being queued during cancellation
    if (this._isCancelling) {
      throw new Error('[vitest-pool]: Cannot run tasks while pool is cancelling')
    }

    // Every runner related failure should make this promise reject so that it's picked by pool.
    // This resolver is used to make the error handling in recursive queue easier.
    const testFinish = withResolvers()

    this.queue.push({ task, resolver: testFinish, method })
    void this.schedule()

    await testFinish.promise
  }

  private async schedule(): Promise<void> {
    if (this.queue.length === 0 || this.activeTasks.length >= this.maxWorkers) {
      return
    }

    const { task, resolver, method } = this.queue.shift()!
    const compileCache = this.acquireCompileCache(task)

    try {
      let isMemoryLimitReached = false
      const runner = this.getPoolRunner(task, method, compileCache?.mode)

      // `setMaxWorkers` can replace the map for the next group before this id is freed
      const workerIds = this.workerIds
      const poolId = runner.poolId ?? this.getConcurrencyId()
      runner.poolId = poolId

      const activeTask = { task, resolver, method, cancelTask }
      this.activeTasks.push(activeTask)

      // active tasks receive cancel signal and shut down gracefully
      async function cancelTask(options?: { force: boolean }) {
        if (options?.force) {
          await runner.stop({ force: true })
        }

        await runner.waitForTerminated()
        resolver.reject(new Error('Cancelled'))
      }

      const onFinished = (message: WorkerResponse) => {
        if (message?.__vitest_worker_response__ && message.type === 'testfileFinished') {
          if (task.memoryLimit && message.usedMemory) {
            isMemoryLimitReached = message.usedMemory >= task.memoryLimit
          }
          if (message.error) {
            this.options.state.catchError(message.error, 'Test Run Error')
          }

          runner.off('message', onFinished)
          runner.off('error', onTaskError)
          resolver.resolve()
        }
      }

      function onTaskError(error: unknown) {
        runner.off('message', onFinished)
        runner.off('error', onTaskError)
        resolver.reject(
          new Error(`[vitest-pool]: Worker ${task.worker} emitted error.`, { cause: error }),
        )
      }

      runner.on('message', onFinished)
      runner.on('error', onTaskError)

      if (!runner.isStarted) {
        runner.prewarm(task.context.files.map((file) => file.filepath))

        const id = setTimeout(
          () =>
            resolver.reject(new Error(`[vitest-pool]: Timeout starting ${task.worker} runner.`)),
          WORKER_START_TIMEOUT,
        )

        await runner
          .start({ workerId: task.context.workerId, memoryLimit: task.memoryLimit })
          .catch((error) =>
            resolver.reject(
              new Error(
                `[vitest-pool]: Failed to start ${task.worker} worker for test files ${formatFiles(task)}.`,
                { cause: error },
              ),
            ),
          )
          .finally(() => clearTimeout(id))
      }

      if (resolver.isRejected) {
        compileCache?.release()
      }

      let span: Span | undefined

      if (!resolver.isRejected) {
        span = runner.startTracesSpan(`vitest.worker.${method}`)

        // Start running the test in the worker
        runner.request(method, task.context)
      }

      await resolver.promise
        .catch((error) => span?.recordException(error))
        .finally(() => span?.end())

      const index = this.activeTasks.indexOf(activeTask)
      if (index !== -1) {
        this.activeTasks.splice(index, 1)
      }

      if (
        !task.isolate &&
        runner.isStarted &&
        !isMemoryLimitReached &&
        this.queue[0]?.task.isolate === false &&
        isEqualRunner(runner, this.queue[0].task)
      ) {
        this.sharedRunners.push(runner)
        return this.schedule()
      }

      // Runner terminations are started but not awaited until the end of full run.
      // Runner termination can also already start from task cancellation.
      if (!runner.isTerminated) {
        const id = setTimeout(() => {
          this.logger.error(
            `[vitest-pool]: Timeout terminating ${task.worker} worker for test files ${formatFiles(task)}.`,
          )
          compileCache?.release()
        }, this.options.teardownTimeout)

        this.exitPromises.push(
          runner
            .stop({ force: resolver.isRejected })
            .finally(() => {
              clearTimeout(id)
              compileCache?.release()
            })
            .catch((error) =>
              this.logger.error(
                `[vitest-pool]: Failed to terminate ${task.worker} worker for test files ${formatFiles(task)}.`,
                error,
              ),
            ),
        )
      } else {
        compileCache?.release()
      }

      workerIds.set(poolId, true)
    }

    // This is mostly to avoid zombie workers when/if Vitest internals run into errors
    catch (error) {
      compileCache?.release()
      return resolver.reject(error)
    }

    return this.schedule()
  }

  async cancel(): Promise<void> {
    // Force exit if previous cancel is still on-going
    // for example when user does 'CTRL+c' twice in row
    const force = this._isCancelling

    // Set flag to prevent new tasks from being queued
    this._isCancelling = true

    const pendingTasks = this.queue.splice(0)

    if (pendingTasks.length) {
      const error = new Error('Cancelled')
      pendingTasks.forEach((task) => task.resolver.reject(error))
    }

    await Promise.all(this.activeTasks.map((task) => task.cancelTask({ force })))
    this.activeTasks = []

    await Promise.all(this.sharedRunners.map((runner) => runner.stop()))
    this.sharedRunners = []

    await Promise.all(this.exitPromises)
    this.exitPromises = []

    this.workerIds.forEach((_, id) => this.freeWorkerId(id))

    // Reset flag after cancellation completes
    this._isCancelling = false
  }

  async close(): Promise<void> {
    await this.cancel()
    stopWatchdog()
  }

  private acquireCompileCache(task: PoolTask) {
    if (!task.env.VITEST_INTERNAL_COMPILE_CACHE || !task.isolate || task.worker === 'typescript') {
      return
    }
    const cacheKey: CompileCacheKey = task.env.NODE_COMPILE_CACHE || task.project
    if (this.activeCacheWriters.has(cacheKey)) {
      const mode: CompileCacheMode =
        supportsReadOnlyCompileCache && task.env.NODE_COMPILE_CACHE ? 'readonly' : 'read'
      return { mode, release() {} }
    }
    this.activeCacheWriters.add(cacheKey)
    let released = false
    return {
      mode: 'write' as const,
      release: () => {
        if (!released) {
          released = true
          this.activeCacheWriters.delete(cacheKey)
        }
      },
    }
  }

  private getPoolRunner(
    task: PoolTask,
    method: 'run' | 'collect',
    compileCacheMode?: CompileCacheMode,
  ): PoolRunner {
    if (task.isolate === false) {
      const index = this.sharedRunners.findIndex((runner) => isEqualRunner(runner, task))

      if (index !== -1) {
        const runner = this.sharedRunners.splice(index, 1)[0]
        runner.reconfigure(task)
        return runner
      }
    }

    let env = task.env
    if (compileCacheMode) {
      env = {
        ...task.env,
        VITEST_INTERNAL_COMPILE_CACHE: compileCacheMode,
        ...(compileCacheMode === 'readonly' ? { NODE_COMPILE_CACHE_READONLY: '1' } : {}),
      }
    }

    const options: PoolOptions = {
      distPath: this.options.distPath,
      project: task.project,
      method,
      environment: task.context.environment,
      env,
      execArgv: task.execArgv,
    }

    switch (task.worker) {
      case 'forks':
        return new PoolRunner(options, new ForksPoolWorker(options))

      case 'vmForks':
        return new PoolRunner(options, new VmForksPoolWorker(options))

      case 'threads':
        return new PoolRunner(options, new ThreadsPoolWorker(options))

      case 'vmThreads':
        return new PoolRunner(options, new VmThreadsPoolWorker(options))

      case 'typescript':
        return new PoolRunner(options, new TypecheckPoolWorker(options))
    }

    const customPool = task.project.config.poolRunner
    if (customPool != null && customPool.name === task.worker) {
      return new PoolRunner(options, customPool.createPoolWorker(options))
    }

    throw new Error(`Runner ${task.worker} is not supported. Test files: ${formatFiles(task)}.`)
  }

  private getConcurrencyId() {
    let concurrencyId: number | undefined

    this.workerIds.forEach((state, id) => {
      if (state && concurrencyId == null) {
        concurrencyId = id
        this.workerIds.set(id, false)
      }
    })

    if (concurrencyId == null) {
      throw new Error('Cannot set concurrency id because there are no valid free ids.')
    }

    return concurrencyId
  }

  private freeWorkerId(id: number) {
    this.workerIds.set(id, true)
  }
}

function withResolvers() {
  let resolve = () => {}
  let reject = (_error: unknown) => {}

  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })

  const resolver = {
    promise,
    resolve,
    reject: (reason: unknown) => {
      resolver.isRejected = true
      reject(reason)
    },
    isRejected: false,
  }

  return resolver
}

function formatFiles(task: PoolTask) {
  return task.context.files.map((file) => file.filepath).join(', ')
}

function isEqualRunner(runner: PoolRunner, task: PoolTask) {
  if (task.isolate) {
    throw new Error('Isolated tasks should not share runners')
  }
  if (runner.worker.name !== task.worker || runner.project !== task.project) {
    return false
  }
  // by default, check that the environments are the same
  // some workers (like vmThreads/vmForks) do not need this check
  if (!runner.worker.canReuse) {
    return isEnvironmentEqual(task.context.environment, runner.environment)
  }
  return runner.worker.canReuse(task)
}

function isEnvironmentEqual(env1: ContextTestEnvironment, env2: ContextTestEnvironment): boolean {
  if (env1.name !== env2.name) {
    return false
  }
  return deepEqual(env1.options, env2.options)
}

function deepEqual(obj1: any, obj2: any): boolean {
  if (obj1 === obj2) {
    return true
  }
  if (obj1 == null || obj2 == null) {
    return obj1 === obj2
  }
  if (typeof obj1 !== 'object' || typeof obj2 !== 'object') {
    return false
  }

  const keys1 = Object.keys(obj1)
  const keys2 = Object.keys(obj2)

  if (keys1.length !== keys2.length) {
    return false
  }

  for (const key of keys1) {
    if (!Object.hasOwn(obj2, key) || !deepEqual(obj1[key], obj2[key])) {
      return false
    }
  }

  return true
}
