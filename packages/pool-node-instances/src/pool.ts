import type { ChildProcess } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import type { PoolOptions, PoolWorker, WorkerRequest } from 'vitest/node'
import type { ControlMessage, ControlType, HostOptions, WorkerMessage } from './protocol.ts'
// The main-process side. Starts child processes (host.cts) and reuses them:
// each test file runs in a new Node.js Environment inside a child process.
// One NodeInstancesPoolWorker is one test file, and a child process runs one
// test file at a time.
import { fork } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deserializeMessage, serializeMessage } from './ipc.ts'
import { availableMemory, overMemoryLimit } from './memory-limit.ts'
import { canUseSnapshotBlob, discardSnapshotBlob, getSnapshotBlob } from './snapshot.ts'
import { isAtLeast } from './support.ts'

export interface PoolContext {
  /** The path of the native addon. */
  addon: string
  snapshot: boolean
  memoryLimit: number | undefined
  inspector: boolean
  resolveCache: boolean
  hostScript?: string
  startTimeout?: number
  stopTimeout?: number
}

interface Registry {
  hosts: Set<Host>
  /** Idle child processes, least recently used first. */
  idle: Host[]
  /** Calls waiting for a child process to become idle or to exit. */
  waiters: (() => void)[]
  /** The most child processes: hosts, together with the ones that are starting. */
  limit: number
  /** Child processes that wait for the snapshot blob, and are not in hosts yet. */
  starting: number
  /** Kept for an older copy of this package that shares this registry. */
  memoryLimit: number
  closed: boolean
  /** From the first test file of a run until the run ends. See attach(). */
  inRun: boolean
  /** Increases at the start of each run. */
  run: number
}

interface SharedState {
  registries: WeakMap<object, Registry>
  allHosts: Set<Host>
  nextId: number
  warnedBlob: boolean
  exitHook?: boolean
  watchdog?: ChildProcess
  watchedPids?: Set<number>
}

const hostScript = fileURLToPath(new URL('./host.cjs', import.meta.url))

// The child processes of each Vitest instance. A child process keeps the
// execArgv, the env, the inspector, coverage, resolveCache, and snapshot
// settings, the native addon, the host script, and the output streams that it
// started with, so an idle child process runs only test files with the same
// key.
//
// Vite can load this module once per config file (a project config that
// imports the pool from outside node_modules). Keep one state per process,
// so that the limits hold for all copies.
const sharedKey = Symbol.for('@vitest/pool-node-instances')
const shared: SharedState = ((globalThis as Record<symbol, SharedState>)[sharedKey] ??= {
  registries: new WeakMap(),
  allHosts: new Set(),
  nextId: 0,
  warnedBlob: false,
})
const { registries, allHosts } = shared

if (!shared.exitHook) {
  shared.exitHook = true
  process.on('exit', () => {
    for (const host of allHosts) {
      if (!host.exited) {
        host.child.kill()
      }
    }
  })
}

const PIPE_ERROR_EXIT_GRACE = 1000
const STDIO_FLUSH_TIMEOUT = 500

export class Host {
  readonly events = new EventEmitter()
  files = 0
  errored = false
  exited = false
  exitReason = ''
  fatalError: Error | undefined
  ready!: Promise<void>
  flushed!: Promise<void>
  printStartupOutput!: () => Promise<void>
  private pipeErrorTimer: NodeJS.Timeout | undefined

  constructor(
    readonly child: ChildProcess,
    readonly key: string,
    readonly registry: Registry,
  ) {
    this.events.setMaxListeners(0)
  }

  clearPipeError(): void {
    clearTimeout(this.pipeErrorTimer)
    this.pipeErrorTimer = undefined
  }

  onError(error: Error): void {
    // A write to an exiting child process can fail with EPIPE,
    // ERR_IPC_CHANNEL_CLOSED, ECONNRESET (Linux socketpair), or EOF (Windows
    // named pipe) before 'exit' arrives. Hold it briefly so 'exit' can report
    // the exit code or signal, and emit 'error' only when a listener exists.
    const fail = (): void => {
      if (this.fatalError) {
        return
      }
      this.clearPipeError()
      this.errored = true
      this.fatalError = error
      this.events.emit('fatal', error)
      if (this.events.listenerCount('error') > 0) {
        this.events.emit('error', error)
      }
    }
    const code = (error as NodeJS.ErrnoException).code
    if (
      code === 'EPIPE' ||
      code === 'ERR_IPC_CHANNEL_CLOSED' ||
      code === 'ECONNRESET' ||
      code === 'EOF'
    ) {
      if (this.exited || this.pipeErrorTimer) {
        return
      }
      this.pipeErrorTimer = setTimeout(() => {
        this.pipeErrorTimer = undefined
        if (!this.exited && this.child.exitCode == null && this.child.signalCode == null) {
          fail()
        }
      }, PIPE_ERROR_EXIT_GRACE)
      this.pipeErrorTimer.unref()
      return
    }
    fail()
  }

  /** Sends a control message and waits for the reply with the same id. */
  request(
    type: ControlType,
    id: number,
    reply: ControlType,
    run?: number,
  ): Promise<ControlMessage> {
    const replied = this.waitFor(reply, id)
    if (this.exited || this.fatalError) {
      return replied
    }
    // The send fails if the child process closed its channel but did not exit
    // yet (EPIPE on Windows). With a callback, the error rejects the request
    // instead of becoming an 'error' event of the child process.
    const failed = new Promise<never>((_, reject) => {
      this.child.send({ __nodeInstancesCtl: type, id, run } satisfies ControlMessage, (error) => {
        if (error) {
          reject(error)
        }
      })
    })
    return Promise.race([replied, failed])
  }

  waitFor(reply: ControlType, id?: number): Promise<ControlMessage> {
    return new Promise((resolve, reject) => {
      const error = (): Error =>
        this.fatalError ?? new Error(`The child process exited ${this.exitReason}`)
      if (this.fatalError || this.exited) {
        return reject(error())
      }
      const cleanup = (): void => {
        this.events.off(`${reply}:${id}`, onReply)
        this.events.off('exit', onEnd)
        this.events.off('fatal', onEnd)
      }
      function onReply(message: ControlMessage): void {
        cleanup()
        resolve(message)
      }
      function onEnd(): void {
        cleanup()
        reject(error())
      }
      this.events.once(`${reply}:${id}`, onReply)
      this.events.once('exit', onEnd)
      this.events.once('fatal', onEnd)
    })
  }
}

function streamFlushed(input: Readable | null): Promise<void> {
  if (!input || input.readableEnded || input.destroyed) {
    return Promise.resolve()
  }
  const stream = input
  return new Promise((resolve) => {
    const timer = setTimeout(done, STDIO_FLUSH_TIMEOUT)
    function done(): void {
      clearTimeout(timer)
      stream.off('end', done)
      stream.off('close', done)
      resolve()
    }
    stream.once('end', done)
    stream.once('close', done)
  })
}

function spawnHost(
  options: PoolOptions,
  context: PoolContext,
  key: string,
  registry: Registry,
  blob: string | undefined,
): Host {
  const inspector = needsInspector(options, context)
  // V8 shares compiled functions between the Environments through its
  // compilation cache. When each test file starts and stops precise coverage,
  // the counts of the shared functions get lost, so V8 coverage differs from a
  // fork. Pass the flag at startup, because v8.setFlagsFromString() aborts
  // when --freeze-flags-after-init is set.
  const injected = [
    ...(blob ? ['--snapshot-blob', blob] : []),
    ...(inspector ? ['--no-compilation-cache'] : []),
  ]
  const hostOptions: HostOptions = {
    addon: context.addon,
    forksUrl: pathToFileURL(resolve(options.distPath, 'workers/forks.js')).href,
    argv1: resolve(options.distPath, 'workers/forks.js'),
    injectedExecArgv: injected.length,
    inspector,
    coverage: usesInspectorCoverage(options),
    resolveCache: context.resolveCache,
    cpu: process.env.VITEST_POOL_NODE_INSTANCES_CPU,
    // 2 seconds earlier: a file system can have a coarse clock.
    since: performance.timeOrigin - 2000,
  }
  const child = fork(context.hostScript ?? hostScript, [], {
    execArgv: [...injected, ...options.execArgv],
    env: { ...options.env, VITEST_POOL_NODE_INSTANCES_HOST: JSON.stringify(hostOptions) },
    // As in forks, stdin is a pipe that the main process never writes to or
    // ends, so process.stdin in a test file does not end. Node.js destroys
    // child.stdin when the child process exits.
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
  })
  const host = new Host(child, key, registry)
  // `end: false`: the logger streams are shared by every worker.
  const { outputStream, errorStream } = options.project.vitest.logger
  const piped: [Readable, Writable][] = []
  let finished = false
  const pipe = (from: Readable, to: Writable): void => {
    if (finished) {
      return
    }
    to.setMaxListeners(to.getMaxListeners() + 1)
    from.pipe(to, { end: false })
    piped.push([from, to])
  }
  if (child.stdout) {
    pipe(child.stdout, outputStream)
  }
  // Keep stderr until the child process is ready: if the blob makes it fail,
  // startHost() prints a warning instead of the crash report.
  const startupOutput: Buffer[] = []
  const keep = (chunk: Buffer): void => void startupOutput.push(chunk)
  let startupPrinted = false
  child.stderr?.on('data', keep)
  let resolveFlushed!: () => void
  host.flushed = new Promise<void>((resolve) => {
    resolveFlushed = resolve
  })
  const removeHost = (): void => {
    registry.hosts.delete(host)
    const index = registry.idle.indexOf(host)
    if (index !== -1) {
      registry.idle.splice(index, 1)
    }
    notifyWaiters(registry)
  }
  const finishHost = (): void => {
    if (finished) {
      return
    }
    finished = true
    child.stderr?.off('data', keep)
    for (const [from, to] of piped.splice(0)) {
      from.unpipe(to)
      to.setMaxListeners(to.getMaxListeners() - 1)
    }
    child.stdout?.resume()
    child.stderr?.resume()
    setRef(child, false)
    allHosts.delete(host)
    resolveFlushed()
  }
  host.ready = host.waitFor('ready').then(() => {
    if (startupPrinted || !child.stderr) {
      return
    }
    child.stderr.off('data', keep)
    for (const chunk of startupOutput.splice(0)) {
      errorStream.write(chunk)
    }
    pipe(child.stderr, errorStream)
  })
  host.ready.catch(() => {})
  host.printStartupOutput = async () => {
    if (startupPrinted) {
      return
    }
    startupPrinted = true
    if (host.exited) {
      await host.flushed
    }
    child.stderr?.off('data', keep)
    for (const chunk of startupOutput.splice(0)) {
      errorStream.write(chunk)
    }
    if (!finished && child.stderr) {
      pipe(child.stderr, errorStream)
    }
  }
  host.events.once('fatal', (error: Error) => {
    removeHost()
    if (
      child.pid === undefined ||
      (child.exitCode !== null && child.exitCode < 0) ||
      (error as NodeJS.ErrnoException).syscall === 'kill'
    ) {
      finishHost()
    } else {
      killHost(host)
    }
  })
  child.on('message', (m: Partial<ControlMessage & WorkerMessage> | null) => {
    if (m?.__nodeInstances !== undefined) {
      host.events.emit(`message:${m.__nodeInstances}`, m.msg)
    } else if (m?.__nodeInstancesCtl) {
      host.events.emit(`${m.__nodeInstancesCtl}:${m.id}`, m)
    }
  })
  child.on('error', (error) => {
    host.onError(error)
    if ((error as NodeJS.ErrnoException).syscall === 'kill') {
      removeHost()
      finishHost()
    }
  })
  child.on('exit', (code, signal) => {
    host.clearPipeError()
    host.exited = true
    host.exitReason = signal ? `with signal ${signal}` : `with exit code ${code}`
    removeHost()
    void Promise.all([streamFlushed(child.stdout), streamFlushed(child.stderr)]).then(finishHost)
    host.events.emit('exit', code, signal)
  })
  allHosts.add(host)
  registry.hosts.add(host)
  watchHostProcess(child, options.distPath)
  return host
}

function watchHostProcess(child: ChildProcess, distPath: string): void {
  const pid = child.pid
  if (pid == null) {
    return
  }
  const script = resolve(distPath, 'workers/watchdog.js')
  if (!existsSync(script)) {
    return
  }
  const watched = (shared.watchedPids ??= new Set())
  let dog = shared.watchdog
  if (!dog || !dog.connected) {
    dog = fork(script, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
      env: { ...process.env, NODE_OPTIONS: undefined },
    })
    dog.unref()
    ;(dog.channel as { unref?: () => unknown } | null)?.unref?.()
    dog.on('error', () => {})
    const spawned = dog
    dog.once('exit', () => {
      if (shared.watchdog === spawned) {
        shared.watchdog = undefined
      }
    })
    shared.watchdog = dog
  }
  watched.add(pid)
  if (dog.connected) {
    dog.send({ type: 'watch', pid })
  }
  child.once('exit', () => {
    watched.delete(pid)
    if (shared.watchdog?.connected) {
      shared.watchdog.send({ type: 'unwatch', pid })
    }
  })
}

function stopWatchdog(): void {
  if (shared.watchdog && (shared.watchedPids?.size ?? 0) === 0 && allHosts.size === 0) {
    if (shared.watchdog.connected) {
      shared.watchdog.disconnect()
    }
    shared.watchdog = undefined
  }
}

// The V8 coverage provider reads coverage through node:inspector in each
// test file's Environment. Like Vitest, treat every provider other than
// istanbul as one that may need it.
export function usesInspectorCoverage(options: PoolOptions): boolean {
  const coverage = options.project.vitest.config.coverage
  return Boolean(coverage?.enabled && coverage.provider !== 'istanbul')
}

export function needsInspector(options: PoolOptions, context: PoolContext): boolean {
  const forced = process.env.VITEST_POOL_NODE_INSTANCES_INSPECTOR
  if (forced) {
    return forced === '1'
  }
  return context.inspector || usesInspectorCoverage(options)
}

function usesSnapshotBlob(options: PoolOptions, context: PoolContext): boolean {
  return context.snapshot && canUseSnapshotBlob(options.execArgv, options.env.NODE_OPTIONS)
}

// Vitest builds one env object and one execArgv array per project in each test
// run and does not mutate them, and builds new ones in the next run. Caching
// the JSON string per object avoids serializing process.env for every test
// file and still matches idle child processes across runs.
const jsonCache = new WeakMap<object, string>()

function cachedJson(value: object): string {
  let cached = jsonCache.get(value)
  if (cached === undefined) {
    cached = JSON.stringify(value)
    jsonCache.set(value, cached)
  }
  return cached
}

export function hostKey(options: PoolOptions, context: PoolContext): string {
  return `${JSON.stringify(context.hostScript ?? hostScript)}\0${JSON.stringify(context.addon)}\0${cachedJson(options.execArgv)}\0${cachedJson(options.env)}\0${needsInspector(options, context)}\0${usesInspectorCoverage(options)}\0${context.resolveCache}\0${usesSnapshotBlob(options, context)}`
}

// Like Vitest's forks pool: if a child process does not exit on SIGTERM, for
// example because a --require module ignores SIGTERM, send SIGKILL.
const KILL_TIMEOUT = 500
// If a child process does not free an Environment in this time, stop it.
const FREE_TIMEOUT = 10_000
// Like Vitest's START_TIMEOUT: if a child process does not become ready or
// create an Environment in this time, stop it and release its worker slot.
const START_TIMEOUT = 60_000
// Vitest's PoolRunner.stop() waits 60 seconds (STOP_TIMEOUT) for the 'stopped'
// reply before it calls worker.stop(). If an environment's teardown() hangs,
// PoolRunner.stop() rejects without calling worker.stop(). Stop the child
// process and release its worker slot after Vitest's timeout and FREE_TIMEOUT.
const STOP_TIMEOUT = START_TIMEOUT + FREE_TIMEOUT

class StartupTimeoutError extends Error {}

async function withStartupTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StartupTimeoutError(message)), ms)
    })
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function killHost(host: Host): void {
  if (host.exited || host.child.killed || !host.child.kill()) {
    return
  }
  const timer = setTimeout(() => {
    if (!host.exited) {
      host.child.kill('SIGKILL')
    }
  }, KILL_TIMEOUT)
  host.events.once('exit', () => clearTimeout(timer))
}

function setRef(child: ChildProcess, ref: boolean): void {
  interface Handle {
    ref?: () => unknown
    unref?: () => unknown
  }
  const handles: (Handle | null | undefined)[] = [
    child,
    child.channel,
    child.stdout as Handle | null,
    child.stderr as Handle | null,
  ]
  for (const handle of handles) {
    if (ref) {
      handle?.ref?.()
    } else {
      handle?.unref?.()
    }
  }
}

async function startHost(
  options: PoolOptions,
  context: PoolContext,
  key: string,
  registry: Registry,
): Promise<Host> {
  const startTimeout = context.startTimeout ?? START_TIMEOUT
  // Count this child process while it waits for the blob, so that another
  // acquireHost() does not start one more over the limit.
  let blob: string | undefined
  let readyToSpawn = false
  registry.starting++
  try {
    blob = usesSnapshotBlob(options, context) ? await getSnapshotBlob(startTimeout) : undefined
    readyToSpawn = true
  } finally {
    registry.starting--
    if (!readyToSpawn) {
      notifyWaiters(registry)
    }
  }
  const host = spawnHost(options, context, key, registry, blob)
  try {
    await withStartupTimeout(host.ready, startTimeout, 'The child process did not start in time')
    return host
  } catch (error) {
    registry.hosts.delete(host)
    killHost(host)
    notifyWaiters(registry)
    await exitAfterClose(host)
    if (!blob || host.fatalError || error instanceof StartupTimeoutError || registry.closed) {
      await host.printStartupOutput()
      throw error
    }
  }
  // A blob from another build of the same Node.js version can make the
  // child process fail before it is ready. Start again without the blob.
  discardSnapshotBlob(blob)
  if (!shared.warnedBlob) {
    shared.warnedBlob = true
    options.project.vitest.logger.warn(
      `[@vitest/pool-node-instances] A child process exited ${host.exitReason} with the cached startup snapshot ${blob}. Starting without it.`,
    )
  }
  const retry = spawnHost(options, context, key, registry, undefined)
  try {
    await withStartupTimeout(retry.ready, startTimeout, 'The child process did not start in time')
    return retry
  } catch (error) {
    registry.hosts.delete(retry)
    killHost(retry)
    notifyWaiters(registry)
    await exitAfterClose(retry)
    await retry.printStartupOutput()
    throw error
  }
}

function getRegistry(options: PoolOptions): Registry {
  const vitest = options.project.vitest
  let registry = registries.get(vitest)
  // Vitest closes and starts again with the same instance when its config
  // changes in watch mode.
  if (!registry || registry.closed) {
    const created: Registry = {
      hosts: new Set(),
      idle: [],
      waiters: [],
      // acquireHost() raises it.
      limit: 0,
      starting: 0,
      memoryLimit: defaultMemoryLimit(options.project),
      closed: false,
      inRun: false,
      run: 0,
    }
    registries.set(vitest, created)
    const vitest5 = isAtLeast(vitest.version, [5, 0, 0])
    // A program can close Vitest and start it again in the same process.
    vitest.onClose(() => closeRegistry(created, vitest5))
    registry = created
  }
  // A registry from an older copy of this package has no starting count.
  registry.starting ??= 0
  return registry
}

// The default memory limit of a child process is like the one that Vitest uses
// for the workers of vmForks and vmThreads.
export function defaultMemoryLimit(
  project: PoolOptions['project'],
  ...system: [constrained?: number, total?: number, cpus?: number]
): number {
  const constrained = system.length > 0 ? system[0] : process.constrainedMemory?.()
  const total = system[1] ?? totalmem()
  const available = availableMemory(constrained, total)
  if (available === 0) {
    return Number.POSITIVE_INFINITY
  }
  const cpus = system[2] ?? availableParallelism()
  const memory = available / (project.vitest.config.watch ? 2 : 1)
  return memory / projectWorkers(project, cpus)
}

// The maxWorkers that Vitest uses for the test files of a project. Vitest 5
// resolves it in the config of each project. Vitest 4 leaves it unset by
// default, and then uses the root config or a default from the CPU count.
function projectWorkers(project: PoolOptions['project'], cpus = availableParallelism()): number {
  const valid = (n: number | undefined): n is number =>
    n !== undefined && Number.isFinite(n) && n > 0
  if (valid(project.config.maxWorkers)) {
    return project.config.maxWorkers
  }
  const { maxWorkers, watch } = project.vitest.config
  if (valid(maxWorkers)) {
    return maxWorkers
  }
  return watch ? Math.max(Math.floor(cpus / 2), 1) : Math.max(cpus - 1, 1)
}

// Vitest 5 calls this after it stopped every worker; a child process can still
// be busy only if PoolRunner.stop() failed before worker.stop(), so stop every
// child process now. Vitest 4 calls this concurrently with closing the pool,
// so a child process can still run a test file: releaseHost() stops it after
// the file, and stopTimer in NodeInstancesPoolWorker.send() stops it if teardown
// times out.
async function closeRegistry(registry: Registry, vitest5: boolean): Promise<void> {
  registry.closed = true
  // allHosts also has the child processes that were stopped but did not exit
  // yet.
  const hosts = [...allHosts].filter((host) => host.registry === registry)
  const idle = new Set(registry.idle.splice(0))
  for (const host of vitest5 ? hosts : idle) {
    registry.hosts.delete(host)
  }
  notifyWaiters(registry)
  await Promise.all(
    hosts.map(async (host) => {
      if (!host.exited) {
        // An idle child process does not keep the main process alive.
        // Wait for its exit.
        setRef(host.child, true)
        if (vitest5 || idle.has(host)) {
          killHost(host)
        }
      }
      await host.flushed
    }),
  )
  stopWatchdog()
}

// At most one child process per worker. Each child process keeps the memory
// of its largest test file, so more child processes use more memory. Vitest
// starts the next test file before it stops the previous one, so this
// function waits for a child process to become idle.
async function acquireHost(
  options: PoolOptions,
  context: PoolContext,
  { reuse = true } = {},
): Promise<Host> {
  const registry = getRegistry(options)
  // Vitest runs the projects with different maxWorkers one after another. So
  // the limit is the largest maxWorkers of the projects that ran.
  registry.limit = Math.max(registry.limit, projectWorkers(options.project))
  const key = hostKey(options, context)
  const deadline = performance.now() + FREE_TIMEOUT
  // Vitest 4 can close during the wait below, and then Vitest waits for this
  // file. So start the file also after the close: releaseHost() stops the
  // child process after the file.
  for (;;) {
    if (reuse) {
      const index = registry.idle.findLastIndex((host) => host.key === key)
      if (index !== -1) {
        return registry.idle.splice(index, 1)[0]!
      }
    }
    if (registry.hosts.size + registry.starting < registry.limit) {
      break
    }
    if (registry.idle.length > 0) {
      // Make room: stop the child process that waited longest, whatever its
      // key.
      const oldest = registry.idle.shift()!
      registry.hosts.delete(oldest)
      killHost(oldest)
      break
    }
    // Every child process is busy. Vitest runs at most `limit` files at the
    // same time, and this file is one of them, so at least one child process
    // has a file that Vitest finished. Vitest stops that file after the
    // teardown of its test environment, and then the free takes a few
    // milliseconds. If no child process is idle at the deadline, start one
    // more: releaseHost() stops the extra one after its file.
    const left = deadline - performance.now()
    if (left <= 0) {
      break
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, left)
      registry.waiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  return startHost(options, context, key, registry)
}

// closeRegistry() does not wait for a child process that started after it.
// Vitest 4 waits for stop() when it closes, so after the close, stop() waits
// for the exit of the child process.
function exitAfterClose(host: Host): Promise<void> {
  return host.registry.closed ? host.flushed : Promise.resolve()
}

function notifyWaiters(registry: Registry): void {
  for (const waiter of registry.waiters.splice(0)) {
    waiter()
  }
}

function releaseHost(host: Host, freed: ControlMessage, memoryLimit: number): void {
  const { registry } = host
  // Memory that a test file allocated outside the JavaScript heap, or that
  // V8 does not give back, stays in the child process. So does a leak in the
  // JavaScript heap. Start a new one when it gets large, as a fork would.
  // Also start a new one if a child process of the test file still runs: after
  // it exits, it would stay a zombie of this one.
  if (
    registry.closed ||
    freed.runningChildren === true ||
    overMemoryLimit(freed, memoryLimit) ||
    registry.hosts.size > registry.limit
  ) {
    registry.hosts.delete(host)
    killHost(host)
  } else {
    // Let the main process exit while the child process is idle.
    setRef(host.child, false)
    registry.idle.push(host)
  }
  notifyWaiters(registry)
}

export class NodeInstancesPoolWorker implements PoolWorker {
  readonly name = 'node-instances'
  readonly cacheFs = true
  private readonly id = shared.nextId++
  private host: Host | undefined
  private listeners: [string, (...args: any[]) => void][] = []
  private file: string | undefined
  private stopTimer: NodeJS.Timeout | undefined
  private clearStopTimer: (() => void) | undefined

  constructor(
    private readonly options: PoolOptions,
    private readonly context: PoolContext,
  ) {}

  async start(): Promise<void> {
    const host = await acquireHost(this.options, this.context)
    try {
      await this.attach(host)
    } catch (error) {
      if (host.files === 0 || error instanceof StartupTimeoutError) {
        throw error
      }
      // A child process that crashes before the test file starts was broken
      // by an earlier file. Start the file in a new child process, so that it
      // runs as in a fork, and is not missing from the results.
      const reason = host.exitReason ? ` ${host.exitReason}` : ''
      this.options.project.vitest.logger.warn(
        `[@vitest/pool-node-instances] A child process exited${reason} after ${host.files} test files, before the next file started. Starting the file in a new child process.`,
      )
      await this.attach(await acquireHost(this.options, this.context, { reuse: false }))
    }
  }

  private async attach(host: Host): Promise<void> {
    // While a test file runs, the main process waits for the child process.
    if (!host.exited) {
      setRef(host.child, true)
    }
    // A new run (or collect), for example in watch mode or through the Vitest
    // API. Vitest has no event for it, but every test file of a run starts
    // before waitForTestRunEnd() resolves. Two runs that overlap count as one.
    const { registry } = host
    if (!registry.inRun) {
      registry.inRun = true
      registry.run++
      const end = (): void => {
        registry.inRun = false
      }
      void this.options.project.vitest.waitForTestRunEnd().then(end, end)
    }
    try {
      await withStartupTimeout(
        host.request('create', this.id, 'created', registry.run),
        this.context.startTimeout ?? START_TIMEOUT,
        'The child process did not create the environment in time',
      )
    } catch (error) {
      registry.hosts.delete(host)
      killHost(host)
      notifyWaiters(registry)
      if (host.exited) {
        await host.flushed
      }
      await exitAfterClose(host)
      throw error
    }
    this.host = host
  }

  async stop(): Promise<void> {
    this.clearStopTimer?.()
    const host = this.host
    if (!host) {
      return
    }
    this.host = undefined
    for (const [key, callback] of this.listeners) {
      host.events.off(key, callback)
    }
    this.listeners = []
    if (host.exited) {
      await host.flushed
      return
    }
    let freed: ControlMessage | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('The child process did not answer')),
          FREE_TIMEOUT,
        )
      })
      freed = await Promise.race([host.request('free', this.id, 'freed'), timeout])
    } catch {
      if (host.exited && !host.errored) {
        await host.flushed
        const target = this.file ? `the environment of test file ${this.file}` : 'an environment'
        this.options.project.vitest.logger.warn(
          `[@vitest/pool-node-instances] A child process exited ${host.exitReason} when the pool freed ${target}.`,
        )
      } else {
        // The child process does not answer, or it closed its channel. It exits
        // on 'disconnect', but an 'exit' listener can block it.
        host.registry.hosts.delete(host)
        killHost(host)
        notifyWaiters(host.registry)
      }
    } finally {
      clearTimeout(timer)
    }
    if (freed) {
      host.files++
      // The limit of this file's project: projects can set different limits.
      releaseHost(host, freed, this.context.memoryLimit ?? defaultMemoryLimit(this.options.project))
    } else {
      await host.flushed
    }
    await exitAfterClose(host)
  }

  send(message: WorkerRequest): void {
    if (typeof message === 'object' && message !== null && '__vitest_worker_request__' in message) {
      if (message.type === 'run' || message.type === 'collect') {
        const first = message.context?.files?.[0] as string | { filepath?: string } | undefined
        this.file = typeof first === 'object' ? first?.filepath : first
      } else if (message.type === 'stop' && this.host && !this.stopTimer) {
        const host = this.host
        const clear = (): void => {
          clearTimeout(this.stopTimer)
          this.stopTimer = undefined
          this.clearStopTimer = undefined
          host.events.off('exit', clear)
        }
        this.clearStopTimer = clear
        host.events.once('exit', clear)
        this.stopTimer = setTimeout(() => {
          clear()
          if (this.host !== host) {
            return
          }
          this.host = undefined
          for (const [key, callback] of this.listeners) {
            host.events.off(key, callback)
          }
          this.listeners = []
          host.registry.hosts.delete(host)
          killHost(host)
          notifyWaiters(host.registry)
        }, this.context.stopTimeout ?? STOP_TIMEOUT)
        this.stopTimer.unref()
      }
    }
    // Vitest can cancel the run (for example with --bail) before start() has
    // a child process. The test file has not started yet, so drop the
    // message.
    const host = this.host
    if (!host || host.exited) {
      return
    }
    host.child.send(
      { __nodeInstances: this.id, msg: serializeMessage(message) } satisfies WorkerMessage,
      (error) => {
        if (error) {
          host.onError(error)
        }
      },
    )
  }

  on(event: string, callback: (...args: any[]) => void): void {
    const key = event === 'message' ? `message:${this.id}` : event
    this.host!.events.on(key, callback)
    this.listeners.push([key, callback])
  }

  off(event: string, callback: (...args: any[]) => void): void {
    const key = event === 'message' ? `message:${this.id}` : event
    this.host?.events.off(key, callback)
    this.listeners = this.listeners.filter(([k, c]) => k !== key || c !== callback)
  }

  deserialize(data: unknown): unknown {
    return data instanceof Uint8Array ? deserializeMessage(data) : data
  }
}
