import type { VitestFetchResult } from '../../../types/general'
import type {
  LinkedDependency,
  LinkedExternal,
  LinkedMockedModule,
  LinkedModule,
  LinkedProvider,
} from '../../../types/linker'
import type { ModuleInstance } from './types'
import { extname } from 'pathe'

const WASM_RE = /\.wasm(?:$|\?)/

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
  external: LinkedExternal | LinkedProvider,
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
  dependency: LinkedDependency,
  canRequire: (id: string) => boolean,
): boolean {
  if (typeof dependency !== 'object' || !('externalize' in dependency)) {
    return false
  }
  return dependency.providers
    ? Object.values(dependency.providers).some((provider) => isAsyncExternal(provider, canRequire))
    : isAsyncExternal(dependency, canRequire)
}

export function isAncestor(
  instance: ModuleInstance,
  importer: ModuleInstance | undefined,
): boolean {
  for (let current = importer; current; current = current.parent) {
    if (current === instance) {
      return true
    }
  }
  return false
}

export function isMockedDependency(
  dependency: LinkedDependency | undefined,
): dependency is LinkedMockedModule {
  return typeof dependency === 'object' && 'mocked' in dependency
}

export function removeExtension(path: string): string {
  const extension = extname(path)
  return extension ? path.slice(0, -extension.length) : path
}

export function toFetchResult(
  module: LinkedModule,
  source: { code: string; sourceMap: string | undefined },
): Extract<VitestFetchResult, { code: string }> {
  return {
    code: source.code,
    file: module.file,
    id: module.id,
    url: module.url,
    invalidate: false,
    sourceMap: source.sourceMap,
    moduleType: module.moduleType,
  }
}
