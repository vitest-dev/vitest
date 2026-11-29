import type { DevEnvironment, FetchResult, TransformResult } from 'vite'
import type { FetchCachedFileSystemResult } from '../../types/general'
import type {
  LinkedDependency,
  LinkedExternal,
  LinkedModule,
  LinkedModuleGraph,
  LinkedProvider,
} from '../../types/linker'
import type { ExternalAnalysisStore } from './externalAnalysis'
import type { ModuleSideEffectsResolver } from './moduleSideEffects'
import type { ReplacedModules } from './staticMocks'
import { readFileSync } from 'node:fs'
import { normalize } from 'pathe'
import { distDir } from '../../paths'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../utils/modules'
import { splitSourceMap } from '../../utils/moduleSourceMap'
import { findExternalProviders, hasTopLevelAwait } from './externalAnalysis'
import { getStaticMocks } from './staticMocks'
import { getTransformResultSource } from './transformService'

type Fetch = (
  url: string,
  importer: string | undefined,
) => Promise<FetchResult | FetchCachedFileSystemResult>

type FetchedModule = Extract<FetchResult, { code: string }> | FetchCachedFileSystemResult

const VITEST_SPECIFIER_RE = /^@?vitest(?:\/|$)/
const normalizedDistDir = normalize(distDir)

/**
 * The modules that a linker has, they are not sent or fetched again.
 */
export interface LinkSession {
  known: Set<string>
  // the id of each import url that resolves to a known module
  urls: Map<string, string>
  // the modules of each response, until the linker adds them to its graph
  responses: Map<number, { ids: string[]; urls: [url: string, id: string][] }>
  lastResponse: number
}

export function createLinkSession(): LinkSession {
  return { known: new Set(), urls: new Map(), responses: new Map(), lastResponse: 0 }
}

export function acknowledgeResponses(session: LinkSession, acks: number[]): void {
  for (const ack of acks) {
    const response = session.responses.get(ack)
    if (!response) {
      continue
    }
    session.responses.delete(ack)
    for (const id of response.ids) {
      session.known.add(id)
    }
    for (const [url, id] of response.urls) {
      if (session.known.has(id)) {
        session.urls.set(url, id)
      }
    }
  }
}

export async function fetchLinkedModuleGraph(
  environment: DevEnvironment,
  url: string,
  importer: string | undefined,
  session: LinkSession,
  fetch: Fetch,
  resolveSideEffects: ModuleSideEffectsResolver,
  externalStore: ExternalAnalysisStore | undefined,
  replaced: ReplacedModules | undefined,
  original = false,
): Promise<LinkedModuleGraph> {
  const modules: LinkedModule[] = []
  const added = new Set<string>()
  const urls: [string, string][] = []
  const pending: Promise<void>[] = []
  // a url resolves to the same module for every importer
  const fetched = new Map<string, ReturnType<Fetch>>()

  function fetchUrl(specifier: string, importer: string | undefined): ReturnType<Fetch> {
    if (specifier[0] !== '/') {
      return fetch(specifier, importer)
    }
    let result = fetched.get(specifier)
    if (!result) {
      result = fetch(specifier, importer)
      fetched.set(specifier, result)
    }
    return result
  }

  async function resolve(
    specifier: string,
    importer: string | undefined,
    names?: string[] | null,
    isRoot = false,
  ): Promise<LinkedDependency> {
    const external = getWorkerExternal(specifier)
    if (external) {
      return external
    }
    const canReplace = replaced && !(isRoot && original)
    const mockedId = canReplace ? replaced.urls.get(specifier) : undefined
    if (mockedId) {
      return { mocked: mockedId, url: specifier }
    }
    const knownId = specifier[0] === '/' ? session.urls.get(specifier) : undefined
    if (knownId !== undefined && !(canReplace && replaced.ids.has(knownId))) {
      return knownId
    }
    const result = await fetchUrl(specifier, importer)
    if ('externalize' in result) {
      const external: LinkedExternal = { externalize: result.externalize, type: result.type }
      const providers =
        names?.length && result.type === 'module'
          ? await findExternalProviders(environment, result.externalize, names)
          : undefined
      if (providers) {
        const linkedProviders: Record<string, LinkedProvider> = {}
        await Promise.all(
          Object.entries(providers).map(async ([name, provider]) => {
            const linked: LinkedProvider = { externalize: provider.file, name: provider.name }
            linkedProviders[name] = linked
            if (await hasTopLevelAwait(environment, provider.file, externalStore)) {
              linked.topLevelAwait = true
            }
          }),
        )
        external.providers = linkedProviders
      } else if (
        result.type === 'module' &&
        (await hasTopLevelAwait(environment, result.externalize, externalStore))
      ) {
        external.topLevelAwait = true
      }
      return external
    }
    if (!('id' in result)) {
      throw new Error(`[vitest] "${specifier}" was not fetched from the server.`)
    }
    if (canReplace && replaced.ids.has(result.id)) {
      return { mocked: result.id, url: result.url }
    }
    if (specifier[0] === '/') {
      urls.push([specifier, result.id])
    }
    if (!session.known.has(result.id) && !added.has(result.id)) {
      added.add(result.id)
      pending.push(add(result))
    }
    return result.id
  }

  async function add(result: FetchedModule): Promise<void> {
    const transformResult = environment.moduleGraph.getModuleById(result.id)?.transformResult
    const { code, sourceMap } = readSource(transformResult, result)
    const analysis = transformResult?.__vitestLinkAnalysis
    if (!analysis) {
      throw new Error(`[vitest] "${result.id}" was not transformed for the linker.`)
    }
    const importer = result.file || result.id
    const imports = await Promise.all(
      analysis.imports.map(async (specifier): Promise<[string, LinkedDependency]> => {
        try {
          const names = analysis.importedNames?.[specifier]
          return [
            specifier,
            await resolve(specifier, importer, Array.isArray(names) ? names : null),
          ]
        } catch (error) {
          return [specifier, { error }]
        }
      }),
    )
    // like `fetchWarmModules`, the worker reads the code from disk if it is there
    const tmp = transformResult?.__vitestTmp
    const source = typeof tmp === 'string' ? { tmp } : { code, sourceMap }
    modules.push({
      id: result.id,
      url: result.url,
      file: result.file,
      ...source,
      moduleType:
        transformResult?.__vitestModuleType ?? ('cached' in result ? result.moduleType : undefined),
      topLevelAwait: analysis.topLevelAwait,
      imports,
      exports: analysis.exports,
      eager:
        analysis.readsGlobals ||
        resolveSideEffects(environment, result.id, result.file, analysis.sideEffects),
      registersMocks: getStaticMocks(environment, result.id, transformResult)?.some(
        (call) => call.method === 'mock' || call.method === 'unmock',
      ),
    })
  }

  const root = await resolve(url, importer, null, true)
  while (pending.length) {
    await Promise.all(pending.splice(0))
  }
  const response = ++session.lastResponse
  session.responses.set(response, { ids: modules.map((module) => module.id), urls })
  return { root, modules, response }
}

// the worker loads these without asking the server
function getWorkerExternal(specifier: string): LinkedExternal | undefined {
  if (isBuiltin(specifier)) {
    return { externalize: specifier, type: 'builtin' }
  }
  if (isBrowserExternal(specifier)) {
    return { externalize: toBuiltin(specifier), type: 'builtin' }
  }
  if (
    VITEST_SPECIFIER_RE.test(specifier) ||
    specifier.includes(distDir) ||
    specifier.includes(normalizedDistDir)
  ) {
    return { externalize: specifier, type: 'module' }
  }
}

function readSource(
  transformResult: TransformResult | null | undefined,
  result: FetchedModule,
): { code: string; sourceMap: string | undefined } {
  if (transformResult) {
    return getTransformResultSource(transformResult)
  }
  if ('code' in result) {
    return { code: result.code, sourceMap: undefined }
  }
  return splitSourceMap(readFileSync(result.tmp, 'utf-8'))
}
