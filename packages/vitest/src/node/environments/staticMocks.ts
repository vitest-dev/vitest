import type { StaticMockCall } from '@vitest/mocker/node'
import type { DevEnvironment, TransformResult } from 'vite'
import type { ResolvedConfig } from '../types/config'
import { findMockRedirect } from '@vitest/mocker/node'
import { cleanUrl } from '@vitest/utils/helpers'
import { isAbsolute } from 'pathe'
import { normalizeResolvedIdToUrl } from './normalizeUrl'

export interface StaticMockedModules {
  /** Resolved ids of modules that a mock replaces, so they are never loaded. */
  replaced: Set<string>
  /** Resolved ids of modules that a factory replaces, a `__mocks__` file can still import its original. */
  factories: Set<string>
  /** Files in `__mocks__` that can be loaded instead of the original module. */
  redirects: string[]
  /** Resolved ids of modules that are loaded even if they are mocked, for example, in a setup file. */
  restored: Set<string>
}

export interface ReplacedModules {
  ids: Set<string>
  // the url of each replaced module, it is the import specifier in the transformed code
  urls: Map<string, string>
}

const restoringMethods = new Set(['unmock', 'doUnmock', 'importActual', 'requireActual'])

export function getStaticMocks(
  environment: DevEnvironment,
  id: string,
  transformResult?: TransformResult | null,
): StaticMockCall[] | null | undefined {
  return (
    transformResult?.__vitestStaticMocks ??
    environment.pluginContainer.getModuleInfo(id)?.meta?.vitestStaticMocks
  )
}

/**
 * Resolves the static `vi.mock` calls of `importer` and the calls that load the original module.
 */
export async function resolveStaticMocks(
  environment: DevEnvironment,
  config: ResolvedConfig,
  importer: string,
  mocks: StaticMockCall[] | null | undefined,
): Promise<StaticMockedModules> {
  const result: StaticMockedModules = {
    replaced: new Set(),
    factories: new Set(),
    redirects: [],
    restored: new Set(),
  }
  if (!mocks?.length) {
    return result
  }
  const resolvedIds = await Promise.all(
    mocks.map(async (mock) => {
      const resolved = await environment.pluginContainer
        .resolveId(mock.specifier, importer)
        .catch(() => null)
      return resolved?.id
    }),
  )
  mocks.forEach((mock, index) => {
    const id = resolvedIds[index]
    if (id && restoringMethods.has(mock.method)) {
      result.restored.add(id)
    }
  })
  mocks.forEach((mock, index) => {
    if (mock.method !== 'mock') {
      return
    }
    const id = resolvedIds[index]
    const replaces = id != null && !result.restored.has(id)
    if (mock.hasFactory) {
      if (replaces && !mock.factoryLoadsOriginal) {
        result.replaced.add(id)
        result.factories.add(id)
      }
      return
    }
    // without a factory the mock is either redirected to `__mocks__` or
    // generated from the original; options like `{ spy: true }` always use the original
    const redirect = findRedirect(config, mock.specifier, id)
    if (redirect) {
      result.redirects.push(redirect)
      if (replaces && mock.automock) {
        result.replaced.add(id)
      }
    }
  })
  return result
}

// mirrors how the module mocker picks the `__mocks__` file
function findRedirect(
  config: ResolvedConfig,
  specifier: string,
  resolvedId: string | undefined,
): string | null {
  const id = resolvedId ?? specifier
  const moduleDirectories = config.deps.moduleDirectories ?? ['/node_modules/']
  const external =
    !isAbsolute(id) || moduleDirectories.some((dir) => id.includes(dir)) ? specifier : null
  return findMockRedirect(config.root, cleanUrl(id), external, specifier)
}

const resolvedFileMocks = new WeakMap<TransformResult, Promise<StaticMockedModules>>()

/**
 * The modules that the static `vi.mock` factories of the files replace,
 * unless one of the files loads the original module.
 */
export async function getReplacedModules(
  environment: DevEnvironment,
  config: ResolvedConfig,
  files: string[],
): Promise<ReplacedModules | undefined> {
  const pending: Promise<StaticMockedModules>[] = []
  for (const file of files) {
    for (const node of environment.moduleGraph.getModulesByFile(file) ?? []) {
      const transformResult = node.transformResult
      if (!transformResult || node.id == null) {
        continue
      }
      let mocks = resolvedFileMocks.get(transformResult)
      if (!mocks) {
        mocks = resolveStaticMocks(
          environment,
          config,
          node.id,
          getStaticMocks(environment, node.id, transformResult),
        )
        resolvedFileMocks.set(transformResult, mocks)
      }
      pending.push(mocks)
    }
  }
  const results = await Promise.all(pending)
  const restored = new Set(results.flatMap((result) => Array.from(result.restored)))
  const urls = new Map<string, string>()
  const ids = new Set<string>()
  for (const result of results) {
    for (const id of result.factories) {
      if (!restored.has(id)) {
        ids.add(id)
        urls.set(normalizeResolvedIdToUrl(environment, id), id)
      }
    }
  }
  return ids.size ? { ids, urls } : undefined
}
