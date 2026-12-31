import type { VitestFetchResult } from '../../../types/general'
import type { LoaderExternal, LoaderProvider } from '../../../types/moduleLoader'
import type { ModuleRecord, ModuleSource } from './record'
import { isPrimitive } from '@vitest/utils/helpers'
import { extname } from 'pathe'

// the encoded JSON object in the url and in the id
const IMPORT_ATTRIBUTES_RE = /([?&])attributes=(?:eyJ|%7B)[\w%.~!*'()-]*(&?)/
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

// Vite 8.5 adds the import attributes to the url and to the id of the module
export function removeImportAttributes(path: string): string {
  return path.includes('attributes=')
    ? path.replace(IMPORT_ATTRIBUTES_RE, (_, separator, next) => (next ? separator : ''))
    : path
}

// the query with the import attributes, if the url has them
export function getImportAttributes(url: string): string | undefined {
  return IMPORT_ATTRIBUTES_RE.exec(url)?.[0].replace(/^[?&]|&$/g, '')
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

/**
 * Like EvaluateImportCall of ECMA-262. The attributes have no effect here: with
 * `experimental.importAttributes`, Vite adds the ones that it can analyze to the url.
 */
export function checkImportOptions(options: unknown, TypeError: TypeErrorConstructor): void {
  if (options === undefined) {
    return
  }
  if (isPrimitive(options)) {
    throw new TypeError('The second argument of import() must be an object')
  }
  const attributes: unknown = Reflect.get(new Object(options), 'with')
  if (attributes === undefined) {
    return
  }
  if (isPrimitive(attributes)) {
    throw new TypeError("The 'with' option of import() must be an object")
  }
  for (const [name, value] of Object.entries(new Object(attributes))) {
    if (typeof value !== 'string') {
      throw new TypeError(`The import attribute '${name}' must be a string`)
    }
  }
}
