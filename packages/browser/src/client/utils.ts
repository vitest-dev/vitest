import type { BrowserRPC } from '@vitest/browser/client'
import type { Ivya } from 'ivya'
import type { SerializedConfig, VitestTestRunner, WorkerGlobalState } from 'vitest'
import type { OTELCarrier, Traces } from 'vitest/internal/traces'
import type { IframeOrchestrator } from './orchestrator'
import type { CommandsManager } from './tester/tester-utils'
import type { BrowserTraceAttempt } from './tester/trace'

async function importId(id: string): Promise<any> {
  if (isBundled()) {
    return getBrowserState().wrapModule(() => importBundledEntry(id))
  }
  const name = `/@id/${id}`.replace(/\\/g, '/')
  return getBrowserState().wrapModule(() => import(/* @vite-ignore */ name))
}

async function importFs(id: string): Promise<any> {
  if (isBundled()) {
    return getBrowserState().wrapModule(() => importBundledEntry(id))
  }
  const name = `/@fs/${id}`.replace(/\\/g, '/')
  return getBrowserState().wrapModule(() => import(/* @vite-ignore */ name))
}

export function isBundled(): boolean {
  return getConfig().bundledEnvironments.includes('client')
}

const bundledEntryUrls = new Map<string, string>()

/**
 * The bundle serves every file from its entry chunk.
 * A new `query` evaluates the chunk again.
 */
export async function importBundledEntry(file: string, query?: string): Promise<any> {
  const rpc = getWorkerState().rpc as unknown as BrowserRPC
  const url = await rpc.resolveBundledEntry(file)
  if (!url) {
    throw new Error(
      `Cannot import "${file}" because it is not an entry point of the bundle. Restart Vitest to bundle new files.`,
    )
  }
  bundledEntryUrls.set(file, url)
  return query ? import(/* @vite-ignore */ `${url}?${query}`) : import(/* @vite-ignore */ url)
}

/**
 * Stack traces point to the chunk that bundled the file.
 */
export function getBundledEntryUrl(file: string): string | undefined {
  return bundledEntryUrls.get(file)
}

export const moduleRunner = {
  isBrowser: true,

  import: (id: string): Promise<any> => {
    if (id[0] === '/' || id[1] === ':') {
      return importFs(id)
    }
    return importId(id)
  },
}

// a bare specifier throws until a map defines it, so a map appended now
// tells whether this document accepts an import map after a module has loaded
export function supportsLateImportMaps(): boolean {
  const specifier = '__vitest_import_map_probe__'
  const script = document.createElement('script')
  script.type = 'importmap'
  script.textContent = JSON.stringify({ imports: { [specifier]: `/${specifier}` } })
  document.head.append(script)
  try {
    import.meta.resolve(specifier)
    return true
  } catch {
    return false
  }
}

export const now: () => number = globalThis.performance
  ? globalThis.performance.now.bind(globalThis.performance)
  : Date.now

export function getConfig(): SerializedConfig {
  return getBrowserState().config
}

export function ensureAwaited<T>(promise: (error?: Error) => Promise<T>): Promise<T> {
  const test = getWorkerState().current
  if (!test || test.type !== 'test') {
    return promise()
  }
  let awaited = false
  const sourceError = new Error('STACK_TRACE_ERROR')
  test.onFinished ??= []
  test.onFinished.push(() => {
    if (!awaited) {
      const error = new Error(
        `The call was not awaited. This method is asynchronous and must be awaited; otherwise, the call will not start to avoid unhandled rejections.`,
      )
      error.stack = sourceError.stack?.replace(sourceError.message, error.message)
      throw error
    }
  })
  // don't even start the promise if it's not awaited to not cause any unhanded promise rejections
  let promiseResult: Promise<T> | undefined
  return {
    then(onFulfilled, onRejected) {
      awaited = true
      return (promiseResult ||= promise(sourceError)).then(onFulfilled, onRejected)
    },
    catch(onRejected) {
      awaited = true
      return (promiseResult ||= promise(sourceError)).catch(onRejected)
    },
    finally(onFinally) {
      awaited = true
      return (promiseResult ||= promise(sourceError)).finally(onFinally)
    },
    [Symbol.toStringTag]: 'Promise',
  } satisfies Promise<T>
}

// This object is the shared runtime bus for browser artifacts loaded into the
// same page. Some browser code is built and served as independent bundles, so
// getBrowserState() is the API they use to share runtime state instead of
// relying on imports resolving to the same module instance.
export interface BrowserRunnerState {
  files: string[]
  runningFiles: string[]
  config: SerializedConfig
  provider: string
  runner: VitestTestRunner
  viteConfig: {
    root: string
  }
  type: 'tester' | 'orchestrator'
  disposeExceptionTracker: () => void
  getLastShrinkSearchRun?: (
    filepath: string | undefined,
  ) => { id: string; name: string } | undefined
  wrapModule: <T>(module: (specifier?: unknown) => T, specifier?: unknown, importer?: string) => T
  iframeId?: string
  sessionId: string
  testerId: string
  otelCarrier?: OTELCarrier
  method: 'run' | 'collect'
  orchestrator?: IframeOrchestrator
  commands: CommandsManager
  activeTraceTaskIds: Set<string>
  browserTraceAttempts: Map<string, BrowserTraceAttempt>
  // import runs in the orchestrator so every tester reuses one module instance
  loadBrowserTraceDomSnapshot?: () => Promise<typeof import('rrweb-snapshot')>
  selectorEngine: Ivya
  traces: Traces
  cleanups: Array<() => unknown>
  cdp?: {
    on: (event: string, listener: (payload: any) => void) => void
    once: (event: string, listener: (payload: any) => void) => void
    off: (event: string, listener: (payload: any) => void) => void
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>
    emit: (event: string, payload: unknown) => void
  }
  aria: typeof import('ivya/aria')
}

/* @__NO_SIDE_EFFECTS__ */
export function getBrowserState(): BrowserRunnerState {
  // @ts-expect-error not typed global
  return window.__vitest_browser_runner__
}

/* @__NO_SIDE_EFFECTS__ */
export function getOrchestratorState(): BrowserRunnerState {
  // @ts-expect-error not typed global
  return window.parent.__vitest_browser_runner__
}

/* @__NO_SIDE_EFFECTS__ */
export function getWorkerState(): WorkerGlobalState {
  // @ts-expect-error not typed global
  const state = window.__vitest_worker__
  if (!state) {
    throw new Error(
      'Worker state is not found. This is an issue with Vitest. Please, open an issue.',
    )
  }
  return state
}
