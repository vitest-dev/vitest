import type { ImportAttributes } from 'node:module'
import type {
  Addon,
  Bridge,
  ControlMessage,
  HostOptions,
  LoadedModule,
  RequireMark,
  ResolvedModule,
  WorkerMessage,
} from './protocol.ts'
// The child process. Creates one Node.js Environment per test file with the
// addon and runs Vitest's fork entry inside it (entry.cts). Messages from the
// main process are routed by worker id.
import { appendFileSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { getHeapStatistics, setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { importFlags, splitNodeOptions } from './node-options.ts'

interface Environment {
  id: number
  /** The id of the Environment in the addon. */
  sid: number
  /** Delivers a serialized message to Vitest's fork entry in the Environment. */
  deliver: ((message: Uint8Array) => void) | undefined
  /** Messages that arrived before the fork entry listened. */
  queue: Uint8Array[]
}

const options: HostOptions = JSON.parse(process.env.VITEST_POOL_NODE_INSTANCES_HOST!)
delete process.env.VITEST_POOL_NODE_INSTANCES_HOST
// oxlint-disable-next-line typescript/no-require-imports -- Node loads the selected .node binary through CommonJS.
const addon: Addon = require(options.addon)
addon.keepSigchldHandler()

// EnvironmentFlags: kOwnsProcessState (1 << 1), kTrackUnmanagedFds (1 << 4),
// and kNoCreateInspector (1 << 9) unless the tests need node:inspector (V8
// coverage, or the inspector option). Without kOwnsProcessState,
// process.chdir() in a test fails a CHECK and aborts this process, because the
// restored context keeps the main thread's methods. With kTrackUnmanagedFds,
// FreeEnvironment() closes the numeric file descriptors that the Environment
// opened with fs.open() or fs.openSync() (such as unclosed file streams) and
// left open. Inherited stdio and IPC descriptors stay open.
const FLAGS = (1 << 1) | (1 << 4) | (options.inspector ? 0 : 1 << 9)

// The Environment sees the same process.argv and process.execArgv as a fork.
const argv = [process.argv[0]!, options.argv1]
const execArgv = process.execArgv.slice(options.injectedExecArgv)
const imports = importFlags(process.env.NODE_OPTIONS ?? '', execArgv)

let run = 0

// Shared by all Environments in this process. See entry.cts. The entries are
// made here, not in an Environment: an object keeps the context that made it
// alive, so an entry made in an Environment would keep that whole
// Environment in memory after it is freed.
const resolved = new Map<string, ResolvedModule>()
const loaded = new Map<string, LoadedModule>()
const moduleCache: Bridge['moduleCache'] = {
  getResolved: (key) => resolved.get(key),
  setResolved: (key, url, format, importAttributes) => {
    let copiedAttributes: ImportAttributes | undefined
    if (importAttributes != null) {
      if (typeof importAttributes !== 'object') {
        return
      }
      try {
        const proto = Reflect.getPrototypeOf(importAttributes)
        if (proto !== null && Reflect.getPrototypeOf(proto) !== null) {
          return
        }
        copiedAttributes = Object.create(null) as ImportAttributes
        for (const name of Reflect.ownKeys(importAttributes)) {
          if (typeof name !== 'string') {
            return
          }
          const descriptor = Reflect.getOwnPropertyDescriptor(importAttributes, name)
          if (
            !descriptor ||
            !descriptor.enumerable ||
            !('value' in descriptor) ||
            (typeof descriptor.value !== 'string' && descriptor.value !== undefined)
          ) {
            return
          }
          copiedAttributes[name] = descriptor.value
        }
      } catch {
        return
      }
    }
    resolved.set(key, { url, format, importAttributes: copiedAttributes })
  },
  getLoaded: (url) => loaded.get(url),
  setLoaded: (url, contextFormat, format, source, file) => {
    // The CommonJS default load step keeps a leading UTF-8 BOM in the string
    // that it returns, which breaks #! ES modules on a later import().
    if (typeof source === 'string' && source.charCodeAt(0) === 0xfeff) {
      return
    }
    const external = addon.externalString(source)
    if (external === undefined) {
      return
    }
    const kept = loaded.get(url)
    if (kept?.file === file && kept.source !== external) {
      return external
    }
    const cached = kept?.file === file ? kept.source : external
    loaded.set(url, { contextFormat, format, source: cached, file, verifiedRun: run })
    return cached
  },
  deleteLoaded: (url) => void loaded.delete(url),
  since: options.since,
}
// Node.js does not unload an addon when an Environment ends, so the list is
// not cleared at a new run.
const addonFiles = new Set<string>()
const addons: Bridge['addons'] = {
  add: (filename) => void addonFiles.add(filename),
  has: (filename) => addonFiles.has(filename),
}
// The wrapper of Module._load() of each Environment (see entry.cts). It is
// made here, not in the Environment, so that the wrappers of all Environments
// share their compiled code: a wrapper made in an Environment starts cold in
// each test file. This process keeps no reference to a wrapper or its mark,
// so they go away with their Environment.
const reflectApply = Reflect.apply
const markRequires: Bridge['markRequires'] = (moduleClass) => {
  const mark: RequireMark = { request: undefined }
  const load: unknown = Reflect.get(moduleClass, '_load')
  if (typeof load !== 'function') {
    return mark
  }
  Reflect.set(
    moduleClass,
    '_load',
    function _load(
      this: unknown,
      request: unknown,
      parent: unknown,
      isMain: unknown,
      options: unknown,
    ): unknown {
      // require() calls Module._load() with isMain false and without options.
      mark.request =
        isMain === false && options === undefined && typeof request === 'string'
          ? request
          : undefined
      try {
        return reflectApply(load, this, [request, parent, isMain, options])
      } finally {
        mark.request = undefined
      }
    },
  )
  return mark
}

const entry = join(__dirname, 'entry.cjs')
// The embedder main script can import only built-in modules, so it loads
// entry.cjs through the Environment's own CommonJS loader.
const LOAD = `return require('module').createRequire(${JSON.stringify(entry)})(${JSON.stringify(entry)})`

const environments = new Map<number, Environment>()

function create(id: number, nextRun: number): void {
  // A file or package.json in node_modules can change between runs. Clear
  // resolved URLs, and let entry.cts check each kept source on its first load
  // in the new run.
  if (nextRun !== run) {
    run = nextRun
    resolved.clear()
  }
  const sid = addon.create(FLAGS, argv, execArgv)
  const s: Environment = { id, sid, deliver: undefined, queue: [] }
  const bridge: Bridge = {
    post: (message) => process.send!({ __nodeInstances: id, msg: message } satisfies WorkerMessage),
    ready: (deliver) => {
      s.deliver = deliver
      if (s.queue.length > 0) {
        setImmediate(() => s.queue.splice(0).forEach((message) => send(s, message)))
      }
    },
    forksUrl: options.forksUrl,
    imports,
    run,
    moduleCache,
    addons,
    resolveCache: options.resolveCache,
    markRequires,
  }
  addon.global(sid).__vitestPoolNodeInstances = bridge
  // If a --require module throws, the addon handles the error as an uncaught
  // exception, and the process exits. If an 'uncaughtException' listener
  // handles the error, the test file cannot start, so stop this process. Write
  // the cause with writeSync(), because a write to a pipe is asynchronous on
  // POSIX and can be lost at the exit.
  if (!addon.load(sid, LOAD)) {
    writeSync(
      2,
      "@vitest/pool-node-instances: An error occurred when the environment of a test file started, for example in a --require module. An 'uncaughtException' listener handled the error, so the test file cannot start.\n",
    )
    process.exit(1)
  }
  environments.set(id, s)
  reply({ __nodeInstancesCtl: 'created', id })
}

// Run the Environment's listener inside its callback scope, so that the
// nextTick callbacks that it schedules run now, not at the Environment's next
// timer or I/O callback.
function send(s: Environment, message: Uint8Array): void {
  if (environments.get(s.id) === s) {
    addon.call(s.sid, s.deliver!, message)
  }
}

// Environments share the process: cwd, environment variables, and umask that
// a test file changes would stay for the next file. Put them back after each
// file, so that every file starts like a new fork.
const baseline = { cwd: process.cwd(), env: { ...process.env }, umask: process.umask() }
const baselineEnvEntries = Object.entries(baseline.env)
function restoreProcessState(): void {
  // Always: each Environment caches process.cwd(), so this Environment does
  // not see a chdir() in another one.
  process.chdir(baseline.cwd)
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(baseline.env, key)) {
      delete process.env[key]
    }
  }
  for (const [key, value] of baselineEnvEntries) {
    if (process.env[key] !== value) {
      process.env[key] = value
    }
  }
  process.umask(baseline.umask)
}

// The Node.js flags of this process, also from NODE_OPTIONS.
const flags = [...splitNodeOptions(process.env.NODE_OPTIONS ?? ''), ...execArgv]

// After a free, V8 does not run a full GC soon, so the heap keeps the
// garbage of the freed Environment. The heap grows to V8's limit for the old
// generation, which can be several times the live heap, and the RSS stays
// high. So after a free, run a full GC if the heap grew by GC_GROWTH since
// the start of this process or the last GC. A GC after every free takes about
// 30-60 ms for each file: on 4 busy CPUs, that made runs of short test files
// up to 17% slower. With the threshold, a child process with little garbage
// per file runs few GCs.
//
// With V8 coverage, each test file starts and stops precise coverage. V8 walks
// every object in the heap both when precise coverage starts and when it stops.
// Run a full GC after each free so that those walks do not scan the garbage of
// earlier files.
const GC_GROWTH = 128 * 1024 * 1024
const gc = takeGc()
// The heap after the last GC, or when this process started. If V8 collected
// the garbage itself, the lowest heap after a free.
let heapBase = heapInUse()

// Test files must not see gc, as with forks, unless the flags expose it.
// V8 adds gc to a context only if --expose-gc is on when the context is
// made. So if a new context has no gc, turn the flag on for one context and
// off again.
function takeGc(): (() => void) | undefined {
  try {
    const exposed: unknown = runInNewContext('typeof gc === "function" ? gc : undefined')
    if (typeof exposed === 'function') {
      return exposed as () => void
    }
    // With --expose-gc-as, gc has another name, and turning the flag off
    // would hide it. With the other flags, V8 aborts or exits when a flag
    // changes.
    const blocked =
      /^--?(expose[-_]gc[-_]as|freeze[-_]flags[-_]after[-_]init|(abort|exit)[-_]on[-_]contradictory[-_]flags)/
    if (flags.some((arg) => blocked.test(arg))) {
      return undefined
    }
    setFlagsFromString('--expose-gc')
    try {
      return runInNewContext('gc')
    } finally {
      setFlagsFromString('--no-expose-gc')
    }
  } catch {
    return undefined
  }
}

function heapInUse(): number {
  const heap = getHeapStatistics()
  return heap.used_heap_size + heap.external_memory
}

function collectGarbage(): void {
  if (!gc) {
    return
  }
  const used = heapInUse()
  heapBase = Math.min(heapBase, used)
  if (!options.coverage && used - heapBase < GC_GROWTH) {
    return
  }
  gc()
  heapBase = heapInUse()
}

// Measurement only: how many contexts stay alive after a full GC.
const contextsLog = process.env.VITEST_POOL_NODE_INSTANCES_CONTEXTS

let freed = 0
function free(id: number): void {
  freed++
  const s = environments.get(id)
  environments.delete(id)
  if (!s) {
    replyFreed(id)
    return
  }
  // The Environment can run callbacks, and change the process state, until the
  // addon frees it. So restore the process state and reply after the free.
  addon.free(s.sid, (running) => {
    restoreProcessState()
    replyFreed(id, running)
  })
}

function replyFreed(id: number, runningChildren = false): void {
  if (contextsLog && gc) {
    gc()
    const heap = getHeapStatistics()
    appendFileSync(
      contextsLog,
      `${JSON.stringify({
        pid: process.pid,
        id,
        native: heap.number_of_native_contexts,
        detached: heap.number_of_detached_contexts,
        used: heap.used_heap_size,
        rss: process.memoryUsage.rss(),
      })}\n`,
    )
  } else {
    collectGarbage()
  }
  const heap = getHeapStatistics()
  reply({
    __nodeInstancesCtl: 'freed',
    id,
    runningChildren,
    rss: process.memoryUsage.rss(),
    heap: { used: heap.used_heap_size, limit: heap.heap_size_limit },
  })
}

function reply(message: ControlMessage): void {
  process.send!(message)
}

// Exit on SIGTERM only if something writes a file at exit: the flags that
// Vitest's fork entry checks (here also from NODE_OPTIONS), V8 coverage, and
// the CPU time measurement. Otherwise a SIGTERM that a test sends to its own
// process would end this process.
if (
  options.cpu ||
  process.env.NODE_V8_COVERAGE ||
  flags.some((arg) => /^--(prof|cpu-prof|heap-prof|diagnostic-dir)/.test(arg))
) {
  process.on('SIGTERM', () => process.exit(0))
}
// The main process exited without stopping this process.
process.on('disconnect', () => process.exit(0))

if (options.cpu) {
  // Measurement only: the main process does not wait for this process, so a
  // time(1) of the main process misses its CPU time.
  const prefix = options.cpu
  process.on('exit', () => {
    const { userCPUTime: user, systemCPUTime: system, maxRSS } = process.resourceUsage()
    writeFileSync(
      `${prefix}.${process.pid}.json`,
      JSON.stringify({ user, system, maxRSS, files: freed }),
    )
  })
}

process.on('message', (m: ControlMessage | WorkerMessage) => {
  if ('__nodeInstancesCtl' in m) {
    if (m.__nodeInstancesCtl === 'create') {
      create(m.id!, m.run!)
    } else if (m.__nodeInstancesCtl === 'free') {
      free(m.id!)
    }
    return
  }
  const s = environments.get(m.__nodeInstances)
  if (!s) {
    return
  }
  if (s.deliver === undefined || s.queue.length > 0) {
    s.queue.push(m.msg)
  } else {
    send(s, m.msg)
  }
})

reply({ __nodeInstancesCtl: 'ready' })
