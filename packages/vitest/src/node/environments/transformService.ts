import type { Span } from '@opentelemetry/api'
import type { StaticMockCall } from '@vitest/mocker/node'
import type {
  DevEnvironment,
  EnvironmentModuleNode,
  ResolvedConfig as ViteResolvedConfig,
  Rollup,
  TransformResult,
} from 'vite'
import type { FetchFunctionOptions, FetchResult } from 'vite/module-runner'
import type {
  FetchCachedFileSystemResult,
  ModuleType,
  TestError,
  VitestFetchResult,
} from '../../types/general'
import type { OTELCarrier, Traces } from '../../utils/traces'
import type {
  CachedInlineModuleMeta,
  CachedModuleImports,
  FileSystemModuleCache,
} from '../cache/fsModuleCache'
import type { ModuleLoaderTransformOptions } from '../moduleLoader/transform'
import type { VitestResolver } from '../resolver'
import type { ResolvedConfig, ResolvedLazyImportsOptions } from '../types/config'
import { hash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { isExternalUrl, unwrapId } from '@vitest/utils/helpers'
import { dirname, isAbsolute, join } from 'pathe'
import c from 'tinyrainbow'
import { fetchModule } from 'vite'
import { createDebugger } from '../../utils/debugger'
import { getModuleLoaderOptions } from '../moduleLoader/environment'
import { moduleLoaderTransform } from '../moduleLoader/transform'
import { detectModuleType } from '../resolver'
import { fsPathFromId } from '../vite'
import {
  isPayloadUrl,
  resolveSourceMapSources,
  setExecutedChunk,
  waitForLatestBundle,
} from './bundledEnvironments'
import { normalizeResolvedIdToUrl } from './normalizeUrl'
import { getStaticMocks } from './staticMocks'

const debugFs = createDebugger('vitest:cache:fs')

const saveCachePromises = new Map<
  string,
  Promise<VitestFetchResult | FetchCachedFileSystemResult>
>()
const readFilePromises = new Map<string, Promise<string | null>>()

// they parse the module before it runs
const JSON_PLUGINS = ['vite:json', 'builtin:vite-json', 'vite:import-attribute-loaders']

export class ModuleTransformService {
  private tmpDirectories = new Set<string>()
  private fsCacheEnabled: boolean
  // the module type is only needed by the evaluator to decide if CJS
  // variables should be provided to the module, so don't waste time
  // on the detection when every module receives them
  private detectModuleType: boolean

  constructor(
    private resolver: VitestResolver,
    private config: ResolvedConfig,
    private fsCache: FileSystemModuleCache,
    private traces: Traces,
    private tmpProjectDir: string,
  ) {
    this.fsCacheEnabled = config.fsModuleCache === true
    this.detectModuleType = config.injectCjsGlobals === false
  }

  async fetch(
    url: string,
    importer: string | undefined,
    environment: DevEnvironment,
    makeTmpCopies?: boolean,
    options?: FetchFunctionOptions,
    otelCarrier?: OTELCarrier,
  ): Promise<FetchResult | FetchCachedFileSystemResult> {
    await this.traces.waitInit()
    const context = otelCarrier ? this.traces.getContextFromCarrier(otelCarrier) : undefined
    return this.traces.$('vitest.module.transform', context ? { context } : {}, (span) =>
      this.fetchInSpan(span, url, importer, environment, makeTmpCopies, options),
    )
  }

  /**
   * Transforms the module like `environment.transformRequest`, but reads and
   * populates the `fsModuleCache` when it is enabled. Returns `null` for externalized modules.
   */
  async transform(id: string, environment: DevEnvironment): Promise<TransformResult | null> {
    await this.traces.waitInit()
    // the module graph keeps the url of the first request, so it has to be the url that workers import
    const url = normalizeResolvedIdToUrl(environment, id)
    const result = await this.traces.$('vitest.module.transform', (span) =>
      this.fetchInSpan(span, url, undefined, environment),
    )
    // externalized modules are loaded by Node without a transform, like in a normal run
    if ('externalize' in result) {
      return null
    }
    if ('id' in result) {
      const transformResult = environment.moduleGraph.getModuleById(result.id)?.transformResult
      if (transformResult) {
        return transformResult
      }
    }
    return environment.transformRequest(url)
  }

  private async fetchInSpan(
    trace: Span,
    url: string,
    importer: string | undefined,
    environment: DevEnvironment,
    makeTmpCopies?: boolean,
    options?: FetchFunctionOptions,
  ): Promise<FetchResult | FetchCachedFileSystemResult> {
    if (url.startsWith('data:')) {
      trace.setAttribute('vitest.module.external', url)
      return { externalize: url, type: 'builtin' }
    }

    if (
      url === '/@vite/client' ||
      url === '@vite/client' ||
      (environment.bundledDev && url === join(environment.config.base, 'bundledDevClient.mjs'))
    ) {
      trace.setAttribute('vitest.module.external', url)
      return { externalize: '/@vite/client', type: 'module' }
    }

    const isFileUrl = url.startsWith('file://')

    if (isExternalUrl(url) && !isFileUrl) {
      trace.setAttribute('vitest.module.external', url)
      return { externalize: url, type: 'network' }
    }

    if (environment.bundledDev) {
      return this.fetchBundled(environment, url, importer, options)
    }

    // handle unresolved id of dynamic import skipped by Vite import analysis
    if (url[0] !== '/') {
      const resolved = await environment.pluginContainer.resolveId(url, importer)
      if (resolved) {
        url = normalizeResolvedIdToUrl(environment, resolved.id)
      }
    }

    const moduleGraphModule = await environment.moduleGraph.ensureEntryFromUrl(unwrapId(url))
    const cached = !!moduleGraphModule.transformResult

    if (moduleGraphModule.file) {
      trace.setAttribute('code.file.path', moduleGraphModule.file)
    }

    if (options?.cached && cached) {
      return { cache: true }
    }

    const externalize = await this.resolver.shouldExternalize(moduleGraphModule.id!)
    if (externalize) {
      if (this.fsCacheEnabled) {
        this.fsCache.recordManifestExternal(
          this.config,
          environment,
          moduleGraphModule.url,
          externalize,
        )
      }
      return { externalize, type: 'module' }
    }

    const cachePath = await this.getCachePath(environment, moduleGraphModule)

    // full fs caching is disabled, but we still want to keep tmp files if makeTmpCopies is enabled
    // this is primarily used by the forks pool to avoid using process.send(bigBuffer)
    if (cachePath == null) {
      const result = await this.fetchAndProcess(
        environment,
        url,
        importer,
        moduleGraphModule,
        options,
      )

      this.recordResult(trace, result)

      if (!makeTmpCopies || !('code' in result)) {
        return result
      }

      const transformResult = moduleGraphModule.transformResult
      const tmpPath = transformResult?.__vitestTmp
      if (typeof tmpPath === 'string') {
        return getCachedResult(result, tmpPath)
      }

      const tmpDir = join(this.tmpProjectDir, environment.name)
      if (!this.tmpDirectories.has(tmpDir)) {
        if (!existsSync(tmpDir)) {
          mkdirSync(tmpDir, { recursive: true })
        }
        this.tmpDirectories.add(tmpDir)
      }

      const tmpFile = join(tmpDir, hash('sha1', result.id, 'hex'))
      return this.cacheResult(result, tmpFile, transformResult).then((result) => {
        if (transformResult) {
          transformResult.__vitestTmp = tmpFile
        }
        return result
      })
    }

    this.fsCache.recordManifestModule(this.config, environment, moduleGraphModule.url, cachePath)

    if (saveCachePromises.has(cachePath)) {
      return saveCachePromises.get(cachePath)!.then((result) => {
        this.recordResult(trace, result)
        return result
      })
    }

    const cachedModule = await this.getCachedModule(
      cachePath,
      environment,
      moduleGraphModule,
      importer,
    )
    if (cachedModule) {
      this.recordResult(trace, cachedModule)
      return cachedModule
    }

    const result = await this.fetchAndProcess(
      environment,
      url,
      importer,
      moduleGraphModule,
      options,
    )
    if ('code' in result) {
      this.fsCache.recordTransform(cachePath)
    }
    const imports = this.getCachedImports(environment, moduleGraphModule)
    const map = moduleGraphModule.transformResult?.map
    const mappings = map && !('version' in map) && map.mappings === ''
    const coverageData = this.fsCache.getCoverageData(environment, moduleGraphModule.id!)

    const cachedResult = await this.cacheResult(
      result,
      cachePath,
      moduleGraphModule.transformResult,
      imports,
      !!mappings,
      coverageData,
    )
    // remember where the code is stored on disk so that repeat fetches and the
    // `fetchWarmModules` snapshot can point at it in this session already, not
    // only after the cache is read back in the next one
    if ('code' in result && moduleGraphModule.transformResult) {
      moduleGraphModule.transformResult.__vitestTmp = cachePath
    }
    return cachedResult
  }

  private async fetchBundled(
    environment: DevEnvironment,
    url: string,
    importer: string | undefined,
    options?: FetchFunctionOptions,
  ): Promise<FetchResult> {
    if (isPayloadUrl(url)) {
      const result = await fetchModule(environment, url, importer, options)
      return this.processBundledResult(environment, result)
    }
    if (!importer) {
      await waitForLatestBundle(environment)
    } else {
      // absolute Windows paths are requested with the `/@id/` prefix
      const file = unwrapId(url)
      if (
        (file.startsWith('file://') || isAbsolute(file)) &&
        !environment.bundledDev?.memoryFiles.has(file)
      ) {
        // everything that is not part of the bundle was externalized when it was built
        const externalize = file.startsWith('file://') ? file : pathToFileURL(file).href
        return { externalize, type: 'module' }
      }
    }
    const result = await fetchModule(environment, url, importer, options).catch(handleRollupError)
    return this.processBundledResult(environment, result)
  }

  // Vite names chunks relative to the output directory and inlines their source maps,
  // stack traces and coverage need absolute paths
  private processBundledResult(environment: DevEnvironment, result: FetchResult): FetchResult {
    if (!('code' in result) || !result.file) {
      return result
    }
    const { code, map } = extractInlineSourceMap(result.code)
    if (!map) {
      return result
    }
    const directory = dirname(result.file)
    // every payload has the same file name, only the query is different
    const id = isPayloadUrl(result.url)
      ? join(directory, `payload-${hash('sha1', result.url, 'hex')}.js`)
      : result.file
    const sourceMap = resolveSourceMapSources(map, directory)
    if (this.config.coverage.enabled) {
      setExecutedChunk(environment, id, { code, map: sourceMap })
    }
    const bundled: VitestFetchResult = {
      ...result,
      id,
      code,
      sourceMap: JSON.stringify(sourceMap),
    }
    return bundled
  }

  private getCachedImports(
    environment: DevEnvironment,
    node: EnvironmentModuleNode,
  ): CachedModuleImports {
    const imports: CachedModuleImports = { urls: [], ids: {} }
    node.importedModules.forEach(({ url, id }) => {
      if (id == null) {
        return
      }
      imports.urls.push(url)
      if (id !== urlToId(environment, url)) {
        imports.ids[url] = id
      }
    })
    return imports
  }

  private recordResult(trace: Span, result: FetchResult | FetchCachedFileSystemResult): void {
    if ('externalize' in result) {
      trace.setAttributes({
        'vitest.fetched_module.external': result.externalize,
        'vitest.fetched_module.type': result.type,
      })
    }
    if ('id' in result) {
      trace.setAttributes({
        'vitest.fetched_module.invalidate': result.invalidate,
        'vitest.fetched_module.id': result.id,
        'vitest.fetched_module.url': result.url,
        'vitest.fetched_module.cache': false,
      })
      if (result.file) {
        trace.setAttribute('code.file.path', result.file)
      }
    }
    if ('code' in result) {
      trace.setAttribute('vitest.fetched_module.code_length', result.code.length)
    }
  }

  private async getCachePath(
    environment: DevEnvironment,
    moduleGraphModule: EnvironmentModuleNode,
  ): Promise<null | string> {
    if (!this.fsCacheEnabled || this.fsCache.getCacheRoot(this.config) == null) {
      return null
    }
    const moduleId = moduleGraphModule.id!

    const memoryCacheKey = this.fsCache.getMemoryCachePath(environment, moduleId)
    // undefined means there is no key in memory
    // null means the file should not be cached
    if (memoryCacheKey !== undefined) {
      return memoryCacheKey
    }

    const fileContent = await this.readFileContentToCache(environment, moduleGraphModule)
    return this.fsCache.generateCachePath(
      this.config,
      environment,
      moduleGraphModule.id!,
      fileContent,
    )
  }

  private async readFileContentToCache(
    environment: DevEnvironment,
    moduleGraphModule: EnvironmentModuleNode,
  ): Promise<string> {
    if (moduleGraphModule.file && !isVirtualFile(moduleGraphModule.file)) {
      const result = await this.readFileConcurrently(moduleGraphModule.file)
      if (result != null) {
        return result
      }
    }

    const loadResult = await environment.pluginContainer.load(moduleGraphModule.id!)
    if (typeof loadResult === 'string') {
      return loadResult
    }
    if (loadResult != null) {
      return loadResult.code
    }
    return ''
  }

  private async getCachedModule(
    cachePath: string,
    environment: DevEnvironment,
    moduleGraphModule: EnvironmentModuleNode,
    importer: string | undefined,
  ): Promise<FetchResult | FetchCachedFileSystemResult | undefined> {
    if (moduleGraphModule.transformResult?.__vitestTmp) {
      if (!existsSync(moduleGraphModule.transformResult.__vitestTmp)) {
        debugFs?.(
          `cached file ${moduleGraphModule.transformResult.__vitestTmp} disappeared, re-transforming`,
        )
        moduleGraphModule.transformResult.__vitestTmp = undefined
        return undefined
      }
      return {
        cached: true as const,
        file: moduleGraphModule.file,
        id: moduleGraphModule.id!,
        tmp: moduleGraphModule.transformResult.__vitestTmp,
        url: moduleGraphModule.url,
        invalidate: false,
        moduleType: await this.cachedModuleType(
          moduleGraphModule.file,
          moduleGraphModule.transformResult.code,
          moduleGraphModule.transformResult,
        ),
      }
    }

    const cachedModule = await this.fsCache.getCachedModule(cachePath)

    if (!cachedModule) {
      return
    }

    const importedModules = await this.resolveCachedImports(environment, cachedModule)
    if (!importedModules) {
      return
    }

    if (cachedModule.file) {
      this.fsCache.watchFile(cachedModule.file)
    }

    // Notify coverage provider that cached results were read
    if (cachedModule.hasCoverageData) {
      this.fsCache.restoreCoverageData(environment, cachedModule.id, cachedModule.coverageData)
    }

    // keep the module graph in sync
    let map: Rollup.SourceMap | null | { mappings: '' } = cachedModule.sourceMap
      ? parseSourceMap(cachedModule.sourceMap)
      : null
    if (map && cachedModule.file) {
      map.file = cachedModule.file
    }
    // mappings is a special source map identifier in rollup
    if (!map && cachedModule.mappings) {
      map = { mappings: '' }
    }
    const moduleType = cachedModule.moduleType
    moduleGraphModule.transformResult = {
      code: cachedModule.code,
      map,
      ssr: true,
      deps: cachedModule.deps,
      dynamicDeps: cachedModule.dynamicDeps,
      __vitestTmp: cachePath,
      __vitestModuleType: moduleType,
      __vitestStaticMocks: cachedModule.staticMocks,
      __vitestSourceMap: cachedModule.sourceMap ?? null,
      __vitestModuleAnalysis: cachedModule.analysis,
      __vitestTestCalls: cachedModule.tests,
    }

    // we populate the module graph to make the watch mode work because it relies on importers
    if (importer) {
      const environmentNode = environment.moduleGraph.getModuleById(importer)
      if (environmentNode) {
        moduleGraphModule.importers.add(environmentNode)
      }
    }

    for (const moduleNode of importedModules) {
      moduleNode.importers.add(moduleGraphModule)
      moduleGraphModule.importedModules.add(moduleNode)
    }

    this.fsCache.recordRead(cachePath)

    return {
      cached: true as const,
      file: cachedModule.file,
      id: cachedModule.id,
      tmp: cachePath,
      url: moduleGraphModule.url,
      invalidate: false,
      moduleType,
    }
  }

  // the cached code imports the urls that Vite resolved when the module was
  // transformed, so the entry is stale once any of them points elsewhere
  private async resolveCachedImports(
    environment: DevEnvironment,
    cachedModule: CachedInlineModuleMeta,
  ): Promise<EnvironmentModuleNode[] | undefined> {
    const safeModulePaths = getSafeModulePaths(environment)
    const { urls, ids } = cachedModule.imports
    const importedModules = await Promise.all(
      urls.map(async (url) => {
        const id = Object.hasOwn(ids, url) ? ids[url] : urlToId(environment, url)
        const moduleNode = await environment.moduleGraph.ensureEntryFromUrl(url).catch(() => null)
        const stale =
          !moduleNode ||
          moduleNode.id !== id ||
          // Vite keeps an import that did not resolve as written
          (url[0] !== '/' &&
            ((await environment.pluginContainer.resolveId(url, cachedModule.id).catch(() => null))
              ?.id ?? id) !== id) ||
          // the resolver trusts /@fs/ urls without checking that the file exists
          (url.startsWith('/@fs/') && moduleNode.file != null && !existsSync(moduleNode.file))
        if (stale) {
          debugFs?.(
            `${c.red('[stale]')} ${cachedModule.id} imports ${url}, which no longer resolves to ${id}`,
          )
          return null
        }
        // import analysis marks out-of-root imports as safe to load from
        // outside `server.fs.allow`; a cached importer never goes through it
        if (url.startsWith('/@fs/') && moduleNode.file) {
          safeModulePaths?.add(moduleNode.file)
        }
        return moduleNode
      }),
    )
    const resolved = importedModules.filter((moduleNode) => moduleNode != null)
    if (resolved.length === importedModules.length) {
      return resolved
    }
  }

  private async fetchAndProcess(
    environment: DevEnvironment,
    url: string,
    importer: string | undefined,
    moduleGraphModule: EnvironmentModuleNode,
    options?: FetchFunctionOptions,
  ): Promise<VitestFetchResult> {
    const moduleRunnerModule = await fetchModule(environment, url, importer, {
      ...options,
      inlineSourceMap: false,
    }).catch((error) => {
      if (getModuleLoaderOptions(environment) && JSON_PLUGINS.includes(error?.plugin)) {
        error.name = 'SyntaxError'
      }
      handleRollupError(error)
    })

    const moduleLoader = getModuleLoaderOptions(environment)
    if ('code' in moduleRunnerModule && moduleLoader) {
      try {
        applyModuleLoaderTransform(moduleGraphModule, moduleRunnerModule, {
          root: environment.config.root,
          ...getSideEffectsOptions(moduleLoader.lazyImports),
        })
      } catch (error) {
        handleRollupError(error)
      }
    }

    const result: VitestFetchResult = processResultSource(environment, moduleRunnerModule)
    if ('code' in result) {
      result.moduleType = await this.cachedModuleType(
        result.file,
        result.code,
        moduleGraphModule.transformResult,
      )
    }
    const transformResult = moduleGraphModule.transformResult
    if (transformResult && moduleGraphModule.id) {
      transformResult.__vitestStaticMocks ??=
        getStaticMocks(environment, moduleGraphModule.id) ?? null
    }
    return result
  }

  private sourceLoader(file: string | null): (() => Promise<string | null>) | undefined {
    if (!file || isVirtualFile(file)) {
      return undefined
    }
    return () => this.readFileConcurrently(file)
  }

  // the module type is a pure function of the module, so detect it at most once
  // and memoize the verdict on the transform result. repeat fetches, the on-disk
  // cache (`cached`), and the `fetchWarmModules` snapshot all reuse it instead of
  // re-detecting. a no-op unless `injectCjsGlobals` is disabled — otherwise every
  // module receives the CJS globals and the type is irrelevant.
  private async cachedModuleType(
    file: string | null,
    code: string,
    transformResult: TransformResult | null | undefined,
  ): Promise<ModuleType | undefined> {
    if (!this.detectModuleType) {
      return undefined
    }
    const moduleType =
      transformResult?.__vitestModuleType ??
      (await detectModuleType(file, code, this.sourceLoader(file)))
    if (transformResult) {
      transformResult.__vitestModuleType = moduleType
    }
    return moduleType
  }

  private async cacheResult(
    result: FetchResult,
    cachePath: string,
    transformResult: TransformResult | null,
    imports?: CachedModuleImports,
    mappings = false,
    coverageData?: unknown,
  ): Promise<FetchResult | FetchCachedFileSystemResult> {
    const returnResult = 'code' in result ? getCachedResult(result, cachePath) : result

    if (saveCachePromises.has(cachePath)) {
      return saveCachePromises.get(cachePath)!
    }

    const savePromise = this.fsCache
      .saveCachedModule(cachePath, result, transformResult, imports, mappings, coverageData)
      .then(() => returnResult)
      .catch((error) => {
        debugFs?.(`failed to cache ${cachePath}, serving it inline: ${error}`)
        return result
      })
      .finally(() => {
        saveCachePromises.delete(cachePath)
      })

    saveCachePromises.set(cachePath, savePromise)

    return savePromise
  }

  private readFileConcurrently(file: string): Promise<string | null> {
    if (!readFilePromises.has(file)) {
      readFilePromises.set(
        file,
        // virtual file can have a "file" property
        readFile(file, 'utf-8')
          .catch(() => null)
          .finally(() => {
            readFilePromises.delete(file)
          }),
      )
    }
    return readFilePromises.get(file)!
  }
}

// \x00 is a virtual file convention
function isVirtualFile(file: string): boolean {
  return file.startsWith('\x00') || file.startsWith('virtual:')
}

// inverts the url that import analysis writes for a resolved id
function urlToId(environment: DevEnvironment, url: string): string {
  if (url.startsWith('/@fs/')) {
    return fsPathFromId(url)
  }
  if (url[0] === '/') {
    return environment.config.root + url
  }
  return url
}

// Vite keeps the set out of its public types
function getSafeModulePaths(environment: DevEnvironment): Set<string> | undefined {
  const config = environment.getTopLevelConfig() as ViteResolvedConfig & {
    safeModulePaths?: Set<string>
  }
  return config.safeModulePaths
}

let SOURCEMAPPING_URL = 'sourceMa'
SOURCEMAPPING_URL += 'ppingURL'

// the source map is sent next to the code, so V8 doesn't compile it with every module
function processResultSource(environment: DevEnvironment, result: FetchResult): VitestFetchResult {
  if (!('code' in result)) {
    return result
  }

  const node = environment.moduleGraph.getModuleById(result.id)
  const sourceMap = node?.transformResult ? getSourceMap(node.transformResult) : undefined

  return {
    ...result,
    code: node?.transformResult?.code || result.code,
    sourceMap,
  }
}

// Vite does not apply its module runner transform in these environments,
// the transformed code of a module is updated in place only once
function applyModuleLoaderTransform(
  node: EnvironmentModuleNode,
  fetchResult: { code: string },
  options: ModuleLoaderTransformOptions,
): void {
  const transformResult = node.transformResult
  if (!transformResult) {
    fetchResult.code = moduleLoaderTransform(fetchResult.code, null, node.url, {
      ...options,
      file: node.file,
    }).code
    return
  }
  if (transformResult.__vitestModuleAnalysis) {
    return
  }
  const transformed = moduleLoaderTransform(transformResult.code, transformResult.map, node.url, {
    ...options,
    file: node.file,
  })
  transformResult.code = transformed.code
  transformResult.map = transformed.map
  transformResult.deps = transformed.deps
  transformResult.dynamicDeps = transformed.dynamicDeps
  transformResult.ssr = true
  transformResult.__vitestModuleAnalysis = transformed.analysis
  transformResult.__vitestTestCalls = transformed.tests.length ? transformed.tests : undefined
  transformResult.__vitestStaticMocks = transformed.staticMocks.length
    ? transformed.staticMocks
    : null
}

function getSideEffectsOptions(
  lazyImports: ResolvedLazyImportsOptions | false,
): ModuleLoaderTransformOptions {
  return lazyImports
    ? {
        propertyReadSideEffects: lazyImports.propertyReadSideEffects !== false,
        unknownGlobalSideEffects: lazyImports.unknownGlobalSideEffects,
      }
    : {}
}

export function getTransformResultSource(result: TransformResult): {
  code: string
  sourceMap: string | undefined
} {
  // reads the source map first, it removes other source map comments from the code
  const sourceMap = getSourceMap(result)
  return { code: result.code, sourceMap }
}

// Vite appends the url of the source and its source map to the end of the code
function extractInlineSourceMap(content: string): { code: string; map?: Rollup.SourceMap } {
  const prefix = `//# ${SOURCEMAPPING_URL}=data:application/json;base64,`
  const start = content.lastIndexOf(prefix)
  if (start === -1) {
    return { code: content }
  }
  const map = Buffer.from(content.slice(start + prefix.length).trim(), 'base64').toString()
  const sourceUrl = content.lastIndexOf('\n//# sourceURL=', start)
  return { code: content.slice(0, sourceUrl === -1 ? start : sourceUrl), map: JSON.parse(map) }
}

const OTHER_SOURCE_MAP_REGEXP = new RegExp(
  `//# ${SOURCEMAPPING_URL}=data:application/json[^,]+base64,([A-Za-z0-9+/=]+)$`,
  'gm',
)

// we don't let Vite inline the source map, because
// - we don't need //# sourceURL since we are running code in VM
//   - important in stack traces and the V8 coverage
// - we need to inject an empty line for --inspect-brk
function getSourceMap(result: TransformResult): string | undefined {
  if (result.__vitestSourceMap !== undefined) {
    return result.__vitestSourceMap ?? undefined
  }

  const map = result.map
  if (!map || !('version' in map)) {
    result.__vitestSourceMap = null
    return undefined
  }

  // to reduce the payload size, we only keep vite node source map, because it's also the only one we use
  OTHER_SOURCE_MAP_REGEXP.lastIndex = 0
  if (OTHER_SOURCE_MAP_REGEXP.test(result.code)) {
    result.code = result.code.replace(OTHER_SOURCE_MAP_REGEXP, '')
  }

  const sourceMap = { ...map }

  // If the first line is not present on source maps, add simple 1:1 mapping ([0,0,0,0], [1,0,0,0])
  // so that debuggers can be set to break on first line
  if (sourceMap.mappings[0] === ';') {
    sourceMap.mappings = `AAAA,CAAA${sourceMap.mappings}`
  }

  result.__vitestSourceMap = JSON.stringify(sourceMap)
  return result.__vitestSourceMap
}

function getCachedResult(
  result: Extract<VitestFetchResult, { code: string }>,
  tmp: string,
): FetchCachedFileSystemResult {
  return {
    cached: true as const,
    file: result.file,
    id: result.id,
    tmp,
    url: result.url,
    invalidate: result.invalidate,
    moduleType: result.moduleType,
  }
}

function parseSourceMap(map: string): Rollup.SourceMap {
  const sourceMap = JSON.parse(map)
  // remove source map mapping added by "getSourceMap" to keep the original behaviour of transformRequest
  if (sourceMap.mappings.startsWith('AAAA,CAAA;')) {
    // 9 because we want to only remove "AAAA,CAAA", but keep ; at the start
    sourceMap.mappings = sourceMap.mappings.slice(9)
  }
  return sourceMap
}

// serialize rollup error on server to preserve details as a test error
export function toRollupError(e: unknown): TestError | undefined {
  if (e instanceof Error && ('plugin' in e || 'frame' in e || 'id' in e)) {
    return {
      name: e.name,
      message: e.message,
      stack: e.stack,
      cause: e.cause as TestError | undefined,
      __vitest_rollup_error__: {
        plugin: (e as any).plugin,
        id: (e as any).id,
        loc: (e as any).loc,
        frame: (e as any).frame,
      },
    }
  }
}

export function handleRollupError(e: unknown): never {
  throw toRollupError(e) ?? e
}

declare module 'vite' {
  export interface TransformResult {
    // on-disk location of the transformed code, written by either the
    // `experimental.fsModuleCache` store or the forks pool's tmp copies
    __vitestTmp?: string
    __vitestModuleType?: ModuleType
    // set by the hoistMocks plugin; null when the file was not hoisted
    __vitestStaticMocks?: StaticMockCall[] | null
    // the source map sent to workers; null when the module has none
    __vitestSourceMap?: string | null
  }
}
