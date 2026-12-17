// Types shared by the main process (pool.ts), the child process (host.cts),
// and the Environment of a test file (entry.cts).
import type { ImportAttributes } from 'node:module'

/** The options of a child process, in VITEST_POOL_NODE_INSTANCES_HOST. */
export interface HostOptions {
  /** The path of the native addon. */
  addon: string
  /** The URL of Vitest's fork entry (dist/workers/forks.js). */
  forksUrl: string
  /** process.argv[1] of a fork. */
  argv1: string
  /** Leading flags in process.execArgv added by the pool itself. */
  injectedExecArgv: number
  /** Create the Environments with an inspector (for V8 coverage). */
  inspector: boolean
  /** Coverage uses a provider other than istanbul. */
  coverage: boolean
  /** Share the resolved modules between the Environments (the resolveCache option). */
  resolveCache: boolean
  /** Measurement only: a path prefix for the CPU time of the process. */
  cpu: string | undefined
  /** See ModuleCache.since. */
  since: number
}

export type ControlType = 'ready' | 'create' | 'created' | 'free' | 'freed'

/** A message that controls the Environments of a child process. */
export interface ControlMessage {
  __nodeInstancesCtl: ControlType
  id?: number
  /** In 'freed': the memory of the child process after it freed the Environment. */
  rss?: number
  /** In 'freed': the JavaScript heap of the child process after it freed the Environment. */
  heap?: { used: number; limit: number }
  /** In 'freed': a child process that the Environment started still runs. */
  runningChildren?: boolean
  /** In 'create': the run. When it changes, a child process clears resolved modules and rechecks loaded ones. */
  run?: number
}

/** A message of Vitest between the main process and a test file. */
export interface WorkerMessage {
  __nodeInstances: number
  /** The message, serialized with serializeMessage(). */
  msg: Uint8Array
}

export interface ResolvedModule {
  url: string
  format: string | null | undefined
  importAttributes: ImportAttributes | undefined
}

export interface LoadedModule {
  /** context.format when the file was read. */
  contextFormat: string | null | undefined
  format: 'module' | 'commonjs' | undefined
  source: string
  /** The device, inode, and change time of the file that was read. */
  file: string
  /** The last run that checked that the file on disk is still this one. */
  verifiedRun: number
}

/** The modules that all Environments of a child process share. */
interface ModuleCache {
  getResolved: (key: string) => ResolvedModule | undefined
  setResolved: (
    key: string,
    url: string,
    format: string | null | undefined,
    importAttributes: ImportAttributes | undefined,
  ) => void
  getLoaded: (url: string) => LoadedModule | undefined
  setLoaded: (
    url: string,
    contextFormat: string | null | undefined,
    format: 'module' | 'commonjs' | undefined,
    source: unknown,
    file: string,
  ) => string | undefined
  deleteLoaded: (url: string) => void
  /** 2 seconds before the main process started. A file that changed later is not kept. */
  since: number
}

/** The file names of the native addons that the Environments of a child process loaded. */
interface LoadedAddons {
  add: (filename: string) => void
  has: (filename: string) => boolean
}

/** The request of the require() call that runs now in an Environment. See entry.cts. */
export interface RequireMark {
  request: string | undefined
}

/** What the child process puts on the global object of an Environment. */
export interface Bridge {
  /** Sends a serialized message of Vitest to the main process. */
  post: (message: Uint8Array) => void
  /** Called when Vitest's fork entry listens for messages. */
  ready: (deliver: (message: Uint8Array) => void) => void
  forksUrl: string
  /** The --import specifiers from NODE_OPTIONS and execArgv, in order. */
  imports: readonly string[]
  /** The current run of the Vitest instance. */
  run: number
  moduleCache: ModuleCache
  addons: LoadedAddons
  /** See HostOptions.resolveCache. */
  resolveCache: boolean
  /**
   * Replaces Module._load() of the Environment with a wrapper that puts the
   * request of each require() call in the returned mark.
   */
  markRequires: (moduleClass: object) => RequireMark
}

/** The native addon (addon/node_instances.cc). */
export interface Addon {
  /** Creates an Environment and returns its id. */
  create: (flags: number, args: string[], execArgs: string[]) => number
  /**
   * Runs pre-execution and an embedder main script. If they throw, handles the
   * error as an uncaught exception of the Environment and returns false.
   */
  load: (id: number, source: string) => boolean
  /** Calls fn(arg) inside a callback scope of the Environment. */
  call: <T>(id: number, fn: (arg: T) => void, arg: T) => unknown
  /** The global object of the Environment. */
  global: (id: number) => Record<string, unknown>
  /**
   * Frees the Environment after uv_run() returns, and then calls done. If id is
   * not a live Environment, does nothing and does not call done. On Windows,
   * runningChildren is always false.
   */
  free: (id: number, done: (runningChildren: boolean) => void) => void
  /**
   * On Linux, keeps the SIGCHLD handler of libuv in this process, so that an
   * addon that installed its own SIGCHLD handler once keeps getting SIGCHLD.
   * Does nothing on other platforms.
   */
  keepSigchldHandler: () => void
  /**
   * Decodes a UTF-8 buffer or view (after removing a leading UTF-8 byte order
   * mark (BOM)), or copies a string, into an external V8 string backed by C++
   * memory.
   */
  externalString: (source: unknown) => string | undefined
}
