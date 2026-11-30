import type { StaticMockCall } from '@vitest/mocker/node'
import type { DevEnvironment, FetchResult, TransformResult } from 'vite'
import type { FetchCachedFileSystemResult } from '../../types/general'
import type {
  LinkedDependency,
  LinkedExternal,
  LinkedMockPath,
  LinkedModule,
  LinkedModuleGraph,
  LinkedModuleUses,
  LinkedProvider,
} from '../../types/linker'
import type { ExternalAnalysisStore } from './externalAnalysis'
import type { ModuleSideEffectsResolver } from './moduleSideEffects'
import type { ReplacedModules } from './staticMocks'
import { readFileSync } from 'node:fs'
import { cleanUrl } from '@vitest/utils/helpers'
import { lookupPackageScopeType } from '@vitest/utils/resolver'
import { dirname, extname, normalize } from 'pathe'
import { distDir } from '../../paths'
import { isBrowserExternal, isBuiltin, toBuiltin } from '../../utils/modules'
import { splitSourceMap } from '../../utils/moduleSourceMap'
import { findExternalProviders, getExternalModuleType, hasTopLevelAwait } from './externalAnalysis'
import { normalizeResolvedIdToUrl } from './normalizeUrl'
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
 * The modules that a module loader has, they are not sent or fetched again.
 */
export interface LinkSession {
  known: Set<string>
  // the id of each import url that resolves to a known module
  urls: Map<string, string>
  // the modules of each response, until the module loader adds them to its graph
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
  getReplaced: (() => Promise<ReplacedModules | undefined>) | undefined,
  original = false,
): Promise<LinkedModuleGraph> {
  // the static mocks of the test file are known after the server transforms it
  let replaced: ReplacedModules | undefined
  let loadingReplaced: Promise<void> | undefined
  const loadReplaced = () =>
    (loadingReplaced ??= getReplaced
      ? getReplaced().then((result) => {
          replaced = result
        })
      : Promise.resolve())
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
    loadsOriginal = false,
  ): Promise<LinkedDependency> {
    const external = getWorkerExternal(specifier)
    if (external) {
      return external
    }
    const replacing = loadsOriginal ? undefined : replaced
    const mockedId = replacing?.urls.get(specifier)
    if (mockedId) {
      return { mocked: mockedId, url: specifier }
    }
    const knownId = specifier[0] === '/' ? session.urls.get(specifier) : undefined
    if (knownId !== undefined && !replacing?.ids.has(knownId)) {
      return knownId
    }
    const result = await fetchUrl(specifier, importer)
    if ('externalize' in result) {
      // the server reports every external as an ES module, the module loader needs the type of Node
      const type =
        result.type === 'module' ? await getExternalModuleType(result.externalize) : result.type
      const external: LinkedExternal = { externalize: result.externalize, type }
      const providers =
        names?.length && type === 'module'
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
        type === 'module' &&
        (await hasTopLevelAwait(environment, result.externalize, externalStore))
      ) {
        external.topLevelAwait = true
      }
      return external
    }
    if (!('id' in result)) {
      throw new Error(`[vitest] "${specifier}" was not fetched from the server.`)
    }
    if (replacing?.ids.has(result.id)) {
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
    await loadReplaced()
    const transformResult = environment.moduleGraph.getModuleById(result.id)?.transformResult
    const { code, sourceMap } = readSource(transformResult, result)
    const analysis = transformResult?.__vitestLinkAnalysis
    if (!analysis) {
      throw new Error(`[vitest] "${result.id}" was not transformed for the linker.`)
    }
    const importer = result.file || result.id
    const imports = await Promise.all(
      analysis.imports.map(async (specifier): Promise<LinkedModule['imports'][number]> => {
        const names = analysis.importedNames?.[specifier]
        let dependency: LinkedDependency
        try {
          dependency = await resolve(specifier, importer, Array.isArray(names) ? names : null)
        } catch (error) {
          dependency = { error }
        }
        const requiredNames = analysis.requiredNames?.[specifier]
        return requiredNames ? [specifier, dependency, requiredNames] : [specifier, dependency]
      }),
    )
    const calls = getStaticMocks(environment, result.id, transformResult)
    const [mocks, requireActual, requireMock] = await Promise.all([
      resolveMockPaths(environment, getSpecifiers(calls, 'mock', 'unmock'), importer),
      resolveRequired(getSpecifiers(calls, 'requireActual'), importer, true),
      resolveRequired(getSpecifiers(calls, 'requireMock'), importer, false),
    ])
    // like `fetchWarmModules`, the worker reads the code from disk if it is there
    const tmp = transformResult?.__vitestTmp
    const source = typeof tmp === 'string' ? { tmp } : { code, sourceMap }
    modules.push({
      id: result.id,
      url: result.url,
      file: result.file,
      ...source,
      // the transformed code tells it, the source of a plugin (like JSON) can look like CommonJS
      // an ES module has no type, so the message has no string for each module
      moduleType: analysis.commonjs ? 'cjs' : undefined,
      topLevelAwait: analysis.topLevelAwait,
      imports,
      reexportOnly: analysis.reexportOnly,
      nodeMode: isNodeMode(result.file) || undefined,
      exportsEnd: analysis.exportsEnd,
      exports: analysis.exports,
      eager: resolveSideEffects(environment, result.id, result.file, analysis.sideEffects),
      mocks,
      requireActual,
      requireMock,
      hoisted: analysis.hoisted || undefined,
      uses: getInlinedUses(analysis.uses, imports),
    })
  }

  // like `vi.importActual` and `vi.importMock`, but before the module runs
  async function resolveRequired(
    specifiers: Set<string>,
    importer: string,
    loadsOriginal: boolean,
  ): Promise<Record<string, LinkedDependency> | undefined> {
    const paths = await resolveMockPaths(environment, specifiers, importer)
    if (!paths) {
      return undefined
    }
    const required: Record<string, LinkedDependency> = {}
    await Promise.all(
      Object.entries(paths).map(async ([specifier, path]) => {
        // the fetch of a path that does not resolve has the error of a missing import
        required[specifier] = await resolve(
          path ? path.url : specifier,
          importer,
          null,
          loadsOriginal,
        ).catch((error) => ({ error }))
      }),
    )
    return required
  }

  const root = await resolve(url, importer, null, original)
  while (pending.length) {
    await Promise.all(pending.splice(0))
  }
  const response = ++session.lastResponse
  session.responses.set(response, { ids: modules.map((module) => module.id), urls })
  return { root, modules, response }
}

// the module loader follows only the imports of the modules that it has
function getInlinedUses(
  uses: LinkedModuleUses | undefined,
  imports: LinkedModule['imports'],
): LinkedModuleUses | undefined {
  const isInlined = (use: string) => typeof imports[Number.parseInt(use)]?.[1] === 'string'
  // the reads are not known, so the module can read every import
  if (!uses) {
    const always = imports.map((_, index) => `${index}*`).filter(isInlined)
    return always.length ? { always } : undefined
  }
  const always = uses.always.filter(isInlined)
  let exports: Record<string, string[]> | undefined
  for (const name in uses.exports) {
    const inlined = uses.exports[name].filter(isInlined)
    if (inlined.length) {
      ;(exports ??= {})[name] = inlined
    }
  }
  if (!always.length && !exports) {
    return undefined
  }
  return exports ? { always, exports } : { always }
}

function getSpecifiers(
  calls: StaticMockCall[] | null | undefined,
  ...methods: string[]
): Set<string> {
  return new Set(calls?.flatMap((call) => (methods.includes(call.method) ? [call.specifier] : [])))
}

// like the `resolve` RPC of the module mocker
async function resolveMockPaths(
  environment: DevEnvironment,
  specifiers: Set<string>,
  importer: string,
): Promise<Record<string, LinkedMockPath | null> | undefined> {
  if (!specifiers.size) {
    return undefined
  }
  const mocks: Record<string, LinkedMockPath | null> = {}
  await Promise.all(
    Array.from(specifiers, async (specifier) => {
      const resolved = await environment.pluginContainer
        .resolveId(specifier, importer)
        .catch(() => null)
      if (!resolved) {
        mocks[specifier] = null
        return
      }
      const file = cleanUrl(resolved.id)
      mocks[specifier] = resolved.external
        ? {
            file,
            url: isBuiltin(resolved.id) ? toBuiltin(resolved.id) : resolved.id,
            id: resolved.id,
          }
        : { file, url: normalizeResolvedIdToUrl(environment, resolved.id), id: resolved.id }
    }),
  )
  return mocks
}

// the importer is `.mjs`, `.mts`, or in a package with `"type": "module"`
function isNodeMode(file: string | null): boolean {
  if (!file) {
    return false
  }
  const path = cleanUrl(file)
  const extension = extname(path)
  if (extension === '.mjs' || extension === '.mts') {
    return true
  }
  if (extension === '.cjs' || extension === '.cts') {
    return false
  }
  return lookupPackageScopeType(dirname(path)) === 'esm'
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
