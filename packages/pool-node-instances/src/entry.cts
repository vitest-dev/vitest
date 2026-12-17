import type { ImportAttributes, ResolveHookSync } from 'node:module'
import type { Bridge, RequireMark } from './protocol.ts'
// Runs inside each test file's Environment, loaded by the Environment's own
// CommonJS loader (host.cts). Runs Vitest's fork entry and connects it to the
// bridge that the host put on the global object.
import { statSync, writeSync } from 'node:fs'
import { Module, registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { deserializeMessage, serializeMessage } from './ipc.ts'

const bridge = Reflect.get(globalThis, '__vitestPoolNodeInstances') as Bridge
Reflect.deleteProperty(globalThis, '__vitestPoolNodeInstances')

// The hooks and the callbacks below run in the same realm as the tests, and
// they run after the tests start. A test can replace a global or a method of
// a built-in object. For example, a setup file can set globalThis.TextDecoder
// to undefined. So save the values here, before the --import modules and the
// tests run. Node.js does the same with its primordials. A --require module
// runs before this file: if it replaces one of these values, this code saves
// the replacement. startsWith(s, x) calls the saved
// String.prototype.startsWith with s as `this`. The lint rule unbound-method
// does not know that uncurryThis() gives `this` to each method.
const uncurryThis = Function.prototype.bind.bind(Function.prototype.call) as <
  T,
  A extends unknown[],
  R,
>(
  fn: (this: T, ...args: A) => R,
) => (self: T, ...args: A) => R
const startsWith = uncurryThis(String.prototype.startsWith)
const includes = uncurryThis(String.prototype.includes)
const arrayJoin = uncurryThis(Array.prototype.join)
const arrayFind = uncurryThis(Array.prototype.find)
const arrayIncludes = uncurryThis(Array.prototype.includes)
const setHas = uncurryThis(Set.prototype.has)
const setAdd = uncurryThis(Set.prototype.add)
const promiseThen = uncurryThis(Promise.prototype.then)
const { stringify } = JSON
const { apply, get: reflectGet, ownKeys } = Reflect
const { assign: objectAssign, create: objectCreate } = Object
const { isArray } = Array
const NativeError = Error
const NativeTypeError = TypeError
const stat = statSync
const write = writeSync
const toPath = fileURLToPath
const format = inspect

// Every Environment starts with empty module caches, so Node.js would resolve
// and read the same files again for each test file. The host keeps one cache
// for all Environments: resolved URLs, and the sources of ES modules and
// CommonJS modules (when a load hook returns the source, the CommonJS loader
// does not read the file). The cache keeps only files in node_modules: a test
// can write a file and require it, and a linked package can be rebuilt
// between runs in watch mode.
const cache = bridge.moduleCache
const currentRun = bridge.run
// A file in node_modules can change too. The cache keeps a file only if it
// did not change after the main process started. On the first load of a kept
// file in a new run, or when the same Environment loads the file a second
// time, the pool checks that the file on disk is still the kept one.
// Returns the device, the inode, and the change time of a file that did not change.
const identify = (url: string): string | undefined => {
  try {
    const { dev, ino, ctimeMs } = stat(toPath(url))
    return ctimeMs < cache.since ? `${dev} ${ino} ${ctimeMs}` : undefined
  } catch {
    return undefined
  }
}
const loadedHere = new Set<string>()
const inNodeModules = (url: string | undefined): boolean =>
  url !== undefined && startsWith(url, 'file:') && includes(url, '/node_modules/')
const hasImportAttributes = (attributes: unknown): boolean =>
  typeof attributes === 'object' && attributes !== null && ownKeys(attributes).length > 0
// A CommonJS resolution also depends on inputs that the hook does not get:
// the paths option of require.resolve(), and Module._resolveFilename(),
// which a test or a library can replace (#47). require() calls
// Module._load() without options, and require.resolve() does not call it.
// So a wrapper of Module._load() (markRequires() in host.cts) marks the
// request of each require(), and the hook caches a CommonJS call only if it
// has the mark and Module._resolveFilename() is the function that every test
// file gets. That function is taken again after the --import modules run
// (start() below).
let resolveFilename: unknown = reflectGet(Module, '_resolveFilename')
const resolveHook =
  (mark: RequireMark): ResolveHookSync =>
  (specifier, context, nextResolve) => {
    // Each call takes the mark, so that a later call cannot use it.
    const fromRequire = mark.request === specifier
    mark.request = undefined
    if (!inNodeModules(context.parentURL)) {
      return nextResolve(specifier, context)
    }
    const conditions = context.conditions
    if (!isArray(conditions)) {
      return nextResolve(specifier, context)
    }
    // Node.js gives a CommonJS call the condition 'require' and no import
    // attributes. A later hook can change the conditions, so check both.
    if (
      (context.importAttributes === undefined || arrayIncludes(conditions, 'require')) &&
      (!fromRequire || reflectGet(Module, '_resolveFilename') !== resolveFilename)
    ) {
      return nextResolve(specifier, context)
    }
    const key = `${context.parentURL}\0${specifier}\0${arrayJoin(conditions, ',')}\0${stringify(context.importAttributes)}`
    const hit = cache.getResolved(key)
    if (hit !== undefined) {
      return {
        url: hit.url,
        format: hit.format,
        importAttributes:
          hit.importAttributes === undefined
            ? undefined
            : objectAssign(objectCreate(null) as ImportAttributes, hit.importAttributes),
        shortCircuit: true,
      }
    }
    const result = nextResolve(specifier, context)
    if (startsWith(result.url, 'node:') || inNodeModules(result.url)) {
      cache.setResolved(key, result.url, result.format, result.importAttributes)
    }
    return result
  }
const hooks = registerHooks({
  // With resolveCache: false, Node.js resolves every module, as in a fork.
  resolve: bridge.resolveCache ? resolveHook(bridge.markRequires(Module)) : undefined,
  load(url, context, nextLoad) {
    if (!inNodeModules(url) || includes(url, '?') || includes(url, '#')) {
      return nextLoad(url, context)
    }
    const again = setHas(loadedHere, url)
    setAdd(loadedHere, url)
    // Node.js checks import attributes in its default load step, so a load
    // with attributes is neither read from nor saved in this URL-only cache.
    if (hasImportAttributes(context.importAttributes)) {
      return nextLoad(url, context)
    }
    const contextFormat = context.format
    const isCjs = context.importAttributes === undefined
    const hit = cache.getLoaded(url)
    // When require() loads a .js file whose package.json file has no "type"
    // field, context.format and result.format are undefined. Only a CommonJS
    // call (no importAttributes) can use that entry. If import() loads the
    // same URL, nextLoad() runs and updates the entry with 'commonjs' or
    // 'module'.
    if (hit !== undefined) {
      const sameRun = !again && hit.verifiedRun === currentRun
      const checkFile = (): boolean => {
        if (sameRun) {
          return true
        }
        if (identify(url) === hit.file) {
          hit.verifiedRun = currentRun
          return true
        }
        cache.deleteLoaded(url)
        return false
      }
      if (hit.format !== undefined) {
        // Explicit 'module' or 'commonjs' matches hit.format. Absence of
        // "type" (null in ESM, undefined in CommonJS) matches only an entry
        // cached without a package "type" (contextFormat null or undefined),
        // and an ESM call with format undefined (a custom resolve hook that
        // skipped package.json) reuses an entry only within the same run.
        const formatMatches =
          contextFormat != null
            ? contextFormat === hit.format
            : (hit.contextFormat == null && isCjs) ||
              (contextFormat === null && hit.contextFormat === null) ||
              (contextFormat === undefined && !isCjs && sameRun && hit.contextFormat == null)
        if (formatMatches && checkFile()) {
          return { format: hit.format, source: hit.source, shortCircuit: true }
        }
      } else if (contextFormat === undefined && isCjs && checkFile()) {
        return { format: undefined, source: hit.source, shortCircuit: true }
      }
    }
    const before = identify(url)
    const result = nextLoad(url, context)
    // Formats such as 'json' and 'wasm' are not cached. Check identify()
    // before and after nextLoad(), so that a file or directory that changes
    // during the read is not kept.
    const format = result.format
    if (
      before !== undefined &&
      (format === 'module' ||
        format === 'commonjs' ||
        (format === undefined && contextFormat === undefined && isCjs)) &&
      result.source != null &&
      identify(url) === before
    ) {
      // The host keeps the source in an external string outside the V8 heap.
      const external = cache.setLoaded(url, contextFormat, format, result.source, before)
      if (external !== undefined) {
        return result.shortCircuit === true
          ? { format, source: external, shortCircuit: true }
          : { format, source: external }
      }
    }
    return result
  },
})

// The hooks of module.register() run inside the hooks above, in nextResolve()
// and nextLoad(). So the load hook would keep a source that such a hook
// changed, for later test files. And while a registerHooks() resolve hook is
// active, Node.js 26.13 gives the format from a module.register() resolve hook
// to the CommonJS loader, which then does not strip the types of a .ts file
// (#50). So module.register() removes the hooks of the pool for the rest of
// the test file, and the file loads modules as in a fork.
const nodeRegister: unknown = reflectGet(Module, 'register')
if (typeof nodeRegister === 'function') {
  // One parameter before the rest, so that register.length is 1, as in Node.js.
  Reflect.set(
    Module,
    'register',
    function register(this: unknown, specifier: unknown, ...rest: unknown[]): unknown {
      hooks.deregister()
      return apply(nodeRegister, this, [specifier, ...rest])
    },
  )
  // So that import { register } from 'node:module' gets the wrapper too.
  syncBuiltinESMExports()
}

// Run Vitest's own fork entry, as the forks pool does. It talks to the main
// process with process.send() and process.on('message'), which a fork has and
// this Environment does not, so connect them to the host. Keep the process
// object and its methods: tests can replace globalThis.process.
const processObject = process
const emit = process.emit.bind(process) as (event: string, ...args: unknown[]) => boolean
const exit = process.exit.bind(process)
const reallyExit = (
  process as NodeJS.Process & { reallyExit: (code?: number) => never }
).reallyExit.bind(process)
const nextTick = process.nextTick.bind(process)
processObject.send = (message: unknown, ...args: unknown[]): boolean => {
  if (
    typeof message !== 'string' &&
    typeof message !== 'object' &&
    typeof message !== 'number' &&
    typeof message !== 'boolean'
  ) {
    throw new NativeTypeError(
      'The "message" argument must be of type string, object, number, or boolean',
    )
  }
  bridge.post(serializeMessage(message))
  const callback = arrayFind(args, (arg) => typeof arg === 'function') as
    | ((error: Error | null) => void)
    | undefined
  if (callback) {
    nextTick(callback, null)
  }
  return true
}
Reflect.set(processObject, 'connected', true)

// All Environments of this process write to the same socket on fd 1 and fd 2.
// end() of process.stdout or process.stderr calls shutdown() on that socket,
// and then the writes of later test files fail with EPIPE (#48). Finish the
// stream without the shutdown, as a worker thread does. Vitest 5 creates both
// streams anyway, when its fork entry loads.
for (const stream of [processObject.stdout, processObject.stderr]) {
  const handle: unknown = Reflect.get(stream, '_handle')
  if (
    typeof handle === 'object' &&
    handle !== null &&
    typeof Reflect.get(handle, 'shutdown') === 'function'
  ) {
    Reflect.set(stream, '_final', (callback: () => void) => callback())
  }
}

// Node.js does not unload addons when an Environment ends. So if an earlier
// test file loaded an addon that is not context-aware, a later file that loads
// it gets "Module did not self-register". Add the cause to this error.
// require() of a .node file also calls process.dlopen().
const addons = bridge.addons
const addonsHere = new Set<string>()
const ADDON_HINT =
  '\n[@vitest/pool-node-instances] This child process loaded this native addon before, for an earlier test file or an earlier run. ' +
  'Node.js can load an addon that is not context-aware (for example, an addon that uses NODE_MODULE()) ' +
  "only once in a process. Run the test files that use this addon in a separate project with pool: 'forks'. " +
  'See https://vitest.dev/config/pool#node-instances'
const loadedByEarlierFile = (filename: string): boolean =>
  !setHas(addonsHere, filename) && addons.has(filename)
// apply() below gives `this` to it.
const nodeDlopen = processObject.dlopen
processObject.dlopen = function dlopen(this: unknown, ...args: unknown[]): void {
  // Pass the arguments as they are: Node.js reads the flags only if there are
  // three or more arguments.
  const filename = args[1]
  try {
    apply(nodeDlopen, this, args)
  } catch (error) {
    // Node.js makes the error in this context, so instanceof works. Compare the
    // whole message: an error for another file, or an error that already has
    // the hint, does not get it.
    if (
      typeof filename === 'string' &&
      loadedByEarlierFile(filename) &&
      error instanceof NativeError &&
      error.message === `Module did not self-register: '${filename}'.`
    ) {
      error.message += ADDON_HINT
    }
    throw error
  }
  // Only a load that succeeds counts. If the initializer of an addon throws, a
  // later file gets the error without the hint.
  if (typeof filename === 'string') {
    setAdd(addonsHere, filename)
    addons.add(filename)
  }
}

async function start(): Promise<void> {
  if (bridge.imports.length > 0) {
    // A computed path, so that the bundler leaves this import alone.
    const flags: typeof import('./import-flags.ts') = await import(
      pathToFileURL(join(__dirname, 'import-flags.js')).href
    )
    await flags.importFlagModules(bridge.imports)
  }
  resolveFilename = reflectGet(Module, '_resolveFilename')
  await import(bridge.forksUrl)
  // Messages arrive as node:v8 serialized bytes; deserialize them in this
  // realm, so that Buffer values are Buffer instances of this realm.
  bridge.ready((bytes) => emit('message', deserializeMessage(bytes)))
}

// If an --import module throws or rejects and an 'unhandledRejection' listener
// (or --unhandled-rejections=warn) handles the rejection, Node.js does not
// exit, and the bridge.ready() method never runs. Write the error with the
// writeSync() function and exit with code 1, like a fork when an --import
// module fails.
void promiseThen(start(), undefined, (error: unknown) => {
  let text: string
  try {
    text = `${format(error)}\n`
  } catch {
    text =
      '@vitest/pool-node-instances: An error occurred when the environment of a test file started.\n'
  }
  try {
    write(2, text)
  } catch {}
  try {
    exit(1)
  } finally {
    reallyExit(1)
  }
})
