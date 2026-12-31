import type { VitestFetchResult } from '../../../types/general'
import type { LoaderExternal, LoaderProvider } from '../../../types/moduleLoader'
import type { ModuleRecord, ModuleSource } from './record'
import { extname } from 'pathe'

const WASM_RE = /\.wasm(?:$|\?)/

// the result of the mocker for an import that no mock replaces
export const NOT_MOCKED: unique symbol = Symbol('not mocked')

// a synchronous request cannot wait for the module, the message says what to use instead
export class SyncRequestError extends Error {}

/**
 * `require` found top-level `await` in the graph of an external, before a module of that graph ran.
 * The modules that wait for the external did not run their own code, so the first import
 * that can wait requests its module again, and the importer of the external waits for `import()`.
 */
export class AsyncExternalError extends SyncRequestError {}

export function isRequireAsyncError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ERR_REQUIRE_ASYNC_MODULE'
  )
}

// `require` cannot load these externals, the importer waits for `import()`
export function isAsyncExternal(
  external: LoaderExternal | LoaderProvider,
  canRequire: (id: string) => boolean,
): boolean {
  if (
    WASM_RE.test(external.externalize) ||
    external.externalize.startsWith('data:') ||
    ('type' in external && external.type === 'network')
  ) {
    return true
  }
  return !canRequire(external.externalize)
}

export function hasAsyncExternal(
  external: LoaderExternal,
  canRequire: (id: string) => boolean,
): boolean {
  return external.providers
    ? Object.values(external.providers).some((provider) => isAsyncExternal(provider, canRequire))
    : isAsyncExternal(external, canRequire)
}

export function removeExtension(path: string): string {
  const extension = extname(path)
  return extension ? path.slice(0, -extension.length) : path
}

export function toFetchResult(
  record: ModuleRecord,
  source: ModuleSource,
): Extract<VitestFetchResult, { code: string }> {
  return {
    code: source.code,
    file: record.file,
    id: record.id,
    url: record.url,
    invalidate: false,
    get sourceMap() {
      return source.sourceMap
    },
    moduleType: record.commonjs ? 'cjs' : undefined,
  }
}

export function createTopLevelAwaitMessage(id: string): string {
  return (
    `[vitest] "${id}" cannot run synchronously, because it or one of its imports has top-level await. ` +
    `Use "vi.importActual", "vi.importMock" or "await importOriginal()" in an async "vi.mock" factory instead.`
  )
}

// the code that reads the module is on the stack, so its modules cannot be requested again
export function withoutRestart<T>(request: () => T): T {
  try {
    return request()
  } catch (error) {
    throw error instanceof AsyncExternalError ? new SyncRequestError(error.message) : error
  }
}
