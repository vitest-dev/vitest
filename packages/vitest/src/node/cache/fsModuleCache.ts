import type { StaticMockCall } from '@vitest/mocker/node'
import type { DevEnvironment, TransformResult } from 'vite'
import type { ModuleType, VitestFetchResult } from '../../types/general'
import type { Vitest } from '../core'
import type { ModuleAnalysis } from '../moduleLoader/transform'
import type { TestCall } from '../testCalls'
import type { ResolvedConfig } from '../types/config'
import { hash } from 'node:crypto'
import fs, { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'pathe'
import c from 'tinyrainbow'
import { searchForWorkspaceRoot } from 'vite'
import { createDebugger } from '../../utils/debugger'
import { appendCacheMeta, appendSourceMap, splitCachedModule } from '../../utils/moduleSourceMap'
import { getModuleLoaderOptions } from '../moduleLoader/environment'
import { withLabel } from '../reporters/renderers/utils'
import { forgetCacheDirTag, tagCacheDir } from './cachedirTag'

const debugFs = createDebugger('vitest:cache:fs')
const debugMemory = createDebugger('vitest:cache:memory')

// written by Vitest versions that stored all modules directly in the cache root
const LEGACY_METADATA_FILE = '_metadata.json'
// changes when the stored analysis of the module loader changes
const MODULE_ANALYSIS_VERSION = 29

interface CacheManifest extends ManifestContent {
  name: string
  root: string
}

interface ManifestContent {
  // environment name -> module url -> cache file name
  modules: Record<string, Record<string, string>>
  // environment name -> module url -> the file that Node imports
  externalized: Record<string, Record<string, string>>
}

type ManifestSection = keyof ManifestContent

const MANIFEST_SECTIONS: ManifestSection[] = ['modules', 'externalized']

interface ManifestState {
  path: string
  name: string
  root: string
  // the content on disk, loaded by the first write in this process
  content?: ManifestContent
  // environment name -> entries recorded since the last write
  environments: Map<string, ManifestEntries>
}

// module url -> cache path for `modules`, or the externalized file
type ManifestEntries = Record<ManifestSection, Map<string, string>>

// Default location of the module cache. It lives inside `node_modules` at the
// workspace root so it's shared by every project. Modules are stored in a folder
// named after the lockfile location and content.
const DEFAULT_CACHE_DIRNAME = '.vitest-cache'

const parallelFsCacheRead = new Map<
  string,
  Promise<{ code: string; sourceMap: string | undefined; meta: CachedInlineModuleMeta } | undefined>
>()

export class FileSystemModuleCache {
  private rootCache: string
  private lockfile: Lockfile | undefined

  private version = '1.0.0-beta.11'
  private fsCacheRoots = new WeakMap<ResolvedConfig, string | null>()
  private fsEnvironmentHashMap = new WeakMap<DevEnvironment, string>()
  private fsCacheKeyGenerators = new WeakMap<ResolvedConfig, Set<CacheKeyIdGenerator>>()
  private warnedDeprecatedIgnore = new Set<string>()
  // this exists only to avoid the perf. cost of reading a file and generating a hash again
  // surprisingly, on some machines this has negligible effect
  private fsCacheKeys = new WeakMap<
    DevEnvironment,
    // Map<id, tmp | null>
    Map<string, string | null>
  >()
  private manifests = new Map<string, ManifestState>()
  private manifestEntries = new WeakMap<DevEnvironment, ManifestEntries>()

  private createdCachePath: string | undefined
  private readModules = new Set<string>()
  private transformedModules = new Set<string>()

  constructor(private vitest: Vitest) {
    this.rootCache =
      vitest.config.fsModuleCachePath ||
      join(searchForWorkspaceRoot(vitest.viteConfig.root), 'node_modules', DEFAULT_CACHE_DIRNAME)
  }

  public defineCacheKeyGenerator(config: ResolvedConfig, callback: CacheKeyIdGenerator): void {
    let generators = this.fsCacheKeyGenerators.get(config)
    if (!generators) {
      generators = new Set()
      this.fsCacheKeyGenerators.set(config, generators)
    }
    generators.add(callback)
  }

  // A plugin can exclude itself from the cache key via `api.vitest.ignoreFsModuleCache`.
  private ignoresFsModuleCache(plugin: { name: string; api?: any }): boolean {
    const api = plugin.api?.vitest
    if (api?.ignoreFsModuleCache === true) {
      return true
    }
    if (api?.experimental?.ignoreFsModuleCache === true) {
      if (!this.warnedDeprecatedIgnore.has(plugin.name)) {
        this.warnedDeprecatedIgnore.add(plugin.name)
        this.vitest.logger.deprecate(
          `The plugin "${plugin.name}" sets \`api.vitest.experimental.ignoreFsModuleCache\`, which is deprecated. Use \`api.vitest.ignoreFsModuleCache\` instead.`,
        )
      }
      return true
    }
    return false
  }

  async clearCache(log = true): Promise<void> {
    const uniquePaths = this.getCacheDirectories()
    uniquePaths.forEach(forgetCacheDirTag)
    await Promise.all(uniquePaths.map((directory) => removeDirectory(directory)))
    if (log) {
      this.vitest.logger.log(`[cache] cleared fs module cache at ${uniquePaths.join(', ')}`)
    }
  }

  private getCacheDirectories(): string[] {
    const directories = [
      this.rootCache,
      ...this.vitest.projects.map((r) => r.config.fsModuleCachePath || this.rootCache),
    ]
    return Array.from(new Set(directories))
  }

  private readCachedFileConcurrently(cachedFilePath: string) {
    if (!parallelFsCacheRead.has(cachedFilePath)) {
      parallelFsCacheRead.set(
        cachedFilePath,
        readFile(cachedFilePath, 'utf-8')
          .then(
            (content) => {
              const { code, sourceMap, meta } = splitCachedModule(content)
              if (meta === undefined) {
                debugFs?.(
                  `${c.red('[empty]')} ${cachedFilePath} exists, but doesn't have a "vitestCache" comment, transforming by vite instead`,
                )
                return
              }

              return {
                code,
                sourceMap,
                meta: this.fromBase64(meta),
              }
            },
            (error) => {
              // another process can remove the cache at any time
              if (error?.code !== 'ENOENT') {
                throw error
              }
              debugFs?.(
                `${c.red('[empty]')} ${cachedFilePath} doesn't exist, transforming by vite first`,
              )
              return undefined
            },
          )
          .finally(() => {
            parallelFsCacheRead.delete(cachedFilePath)
          }),
      )
    }
    return parallelFsCacheRead.get(cachedFilePath)!
  }

  async getCachedModule(cachedFilePath: string): Promise<CachedInlineModuleMeta | undefined> {
    const fileResult = await this.readCachedFileConcurrently(cachedFilePath)
    if (!fileResult) {
      return
    }
    const { code, sourceMap, meta } = fileResult

    debugFs?.(`${c.green('[read]')} ${meta.id} is cached in ${cachedFilePath}`)

    return {
      id: meta.id,
      file: meta.file,
      code,
      sourceMap,
      imports: meta.imports,
      mappings: meta.mappings,
      moduleType: meta.moduleType,
      deps: meta.deps,
      dynamicDeps: meta.dynamicDeps,
      staticMocks: meta.staticMocks,
      analysis: meta.analysis,
      tests: meta.tests,
      hasCoverageData: meta.hasCoverageData,
      coverageData: meta.hasCoverageData ? await readCoverageData(cachedFilePath) : undefined,
    }
  }

  async saveCachedModule(
    cachedFilePath: string,
    fetchResult: VitestFetchResult,
    transformResult: TransformResult | null,
    imports: CachedModuleImports = { urls: [], ids: {} },
    mappings: boolean = false,
    coverageData?: unknown,
  ): Promise<void> {
    if ('code' in fetchResult) {
      const result = {
        file: fetchResult.file,
        id: fetchResult.id,
        imports,
        mappings,
        moduleType: fetchResult.moduleType,
        deps: transformResult?.deps,
        dynamicDeps: transformResult?.dynamicDeps,
        staticMocks: transformResult?.__vitestStaticMocks,
        analysis: transformResult?.__vitestModuleAnalysis,
        tests: transformResult?.__vitestTestCalls,
        hasCoverageData: coverageData !== undefined,
      } satisfies Omit<CachedInlineModuleMeta, 'code' | 'coverageData'>
      debugFs?.(`${c.yellow('[write]')} ${fetchResult.id} is cached in ${cachedFilePath}`)

      await Promise.all([
        // Coverage data is stored in separate file so that it's not transferred to the workers
        result.hasCoverageData &&
          atomicWriteFile(getCoverageDataPath(cachedFilePath), JSON.stringify(coverageData)),

        atomicWriteFile(
          cachedFilePath,
          appendSourceMap(
            appendCacheMeta(fetchResult.code, this.toBase64(result)),
            fetchResult.sourceMap,
          ),
        ),
      ])
    }
  }

  getCoverageData(environment: DevEnvironment, id: string): unknown {
    const coverageProvider = this.vitest.coverageProvider

    if (!this.vitest.config.coverage.enabled || !coverageProvider?.requiresTransform?.(id)) {
      return
    }

    return coverageProvider.getModuleCacheData?.(environment, id)
  }

  /**
   * Passes the data of the coverage provider back to it when the cached module is used
   */
  restoreCoverageData(environment: DevEnvironment, id: string, data: unknown): void {
    this.vitest.coverageProvider?.restoreModuleCacheData?.(environment, id, data)
  }

  // Vite watches the files outside of the root when it loads them, a cached module skips that
  watchFile(file: string): void {
    const server = this.vitest.vite
    // plugins can import modules in `configureServer` before the root server is attached
    if (!server) {
      return
    }
    if (!file.startsWith(`${server.config.root}/`) && existsSync(file)) {
      server.watcher.add(file)
    }
  }

  private toBase64(obj: unknown) {
    const json = JSON.stringify(obj)
    return Buffer.from(json).toString('base64')
  }

  private fromBase64(obj: string) {
    const json = Buffer.from(obj, 'base64').toString('utf-8')
    return JSON.parse(json)
  }

  invalidateCachePath(environment: DevEnvironment, id: string): void {
    debugFs?.(`cache for ${id} in ${environment.name} environment is invalidated`)
    this.fsCacheKeys.get(environment)?.delete(id)
  }

  invalidateAllCachePaths(environment: DevEnvironment): void {
    debugFs?.(`the ${environment.name} environment cache is invalidated`)
    this.fsCacheKeys.get(environment)?.clear()
  }

  recordRead(cachePath: string): void {
    if (!this.transformedModules.has(cachePath)) {
      this.readModules.add(cachePath)
    }
  }

  recordTransform(cachePath: string): void {
    this.readModules.delete(cachePath)
    this.transformedModules.add(cachePath)
  }

  getRunStats(): { read: number; transformed: number; createdCachePath: string | undefined } {
    return {
      read: this.readModules.size,
      transformed: this.transformedModules.size,
      createdCachePath: this.createdCachePath,
    }
  }

  resetRunStats(): void {
    this.createdCachePath = undefined
    this.readModules.clear()
    this.transformedModules.clear()
  }

  getMemoryCachePath(environment: DevEnvironment, id: string): string | null | undefined {
    const result = this.fsCacheKeys.get(environment)?.get(id)
    if (result != null) {
      debugMemory?.(`${c.green('[read]')} ${id} was cached in ${result}`)
    } else if (result === null) {
      debugMemory?.(`${c.green('[read]')} ${id} was bailed out`)
    }
    return result
  }

  /** Returns null when the cache directory cannot be created. */
  getCacheRoot(vitestConfig: ResolvedConfig): string | null {
    if (this.fsCacheRoots.has(vitestConfig)) {
      return this.fsCacheRoots.get(vitestConfig) ?? null
    }
    const directory = vitestConfig.fsModuleCachePath || this.rootCache
    let cacheRoot: string | null = join(directory, this.getLockfileFolder(directory))
    try {
      const isNewDirectory = !existsSync(directory)
      mkdirSync(cacheRoot, { recursive: true })
      tagCacheDir(directory)
      if (isNewDirectory) {
        this.createdCachePath ??= directory
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.vitest.logger.warn(
        withLabel(
          'yellow',
          'Vitest',
          `fsModuleCache is enabled, but its directory "${cacheRoot}" could not be created (${reason}). Continuing without caching modules on disk. Set \`fsModuleCache: false\` to disable the cache and this warning.`,
        ),
      )
      cacheRoot = null
    }
    this.fsCacheRoots.set(vitestConfig, cacheRoot)
    return cacheRoot
  }

  generateCachePath(
    vitestConfig: ResolvedConfig,
    environment: DevEnvironment,
    id: string,
    fileContent: string,
  ): string | null {
    const cacheRoot = this.getCacheRoot(vitestConfig)
    if (cacheRoot == null) {
      return null
    }

    // bail out if file has a glob import because it depends on other files
    // TODO: figure out a way to still support it
    if (hasGlobImport(fileContent, environment.config.consumer)) {
      this.saveMemoryCache(environment, id, null)
      debugMemory?.(`${c.yellow('[write]')} ${id} was bailed out because it has a glob import`)
      return null
    }

    let hashString = ''

    for (const generator of this.fsCacheKeyGenerators.get(vitestConfig) || []) {
      const result = generator({ environment, id, sourceCode: fileContent })
      if (typeof result === 'string') {
        hashString += result
      }
      if (result === false) {
        this.saveMemoryCache(environment, id, null)
        debugMemory?.(`${c.yellow('[write]')} ${id} was bailed out by a custom generator`)
        return null
      }
    }

    const config = environment.config
    // coverage provider is dynamic, so we also clear the whole cache if
    // vitest.enableCoverage/vitest.disableCoverage is called
    const coverageProvider = this.vitest.coverageProvider

    // `mcdc` changes the instrumented code
    const coverageAffectsCache =
      this.vitest.config.coverage.enabled && coverageProvider?.requiresTransform?.(id)
        ? `${coverageProvider.name}@${coverageProvider.version}${this.vitest.config.coverage.mcdc ? '+mcdc' : ''}`
        : 'false'

    let environmentHash = this.fsEnvironmentHashMap.get(environment)
    if (!environmentHash) {
      const moduleLoader = getModuleLoaderOptions(environment)
      const cacheConfig = JSON.stringify(
        {
          root: config.root,
          // at the moment, Vitest always forces base to be /
          base: config.base,
          mode: config.mode,
          consumer: config.consumer,
          resolve: config.resolve,
          // the experimental options of Vite that change the transformed code,
          // the types of older versions do not have all of them
          experimental: [
            'importAttributes',
            'preserveImportDefer',
            'importGlobRestoreExtension',
          ].map((name) => Reflect.get(config.experimental, name)),
          injectCjsGlobal: vitestConfig.injectCjsGlobals,
          // Vitest transforms these modules itself for the module loader
          syncModuleRunner: moduleLoader && [
            MODULE_ANALYSIS_VERSION,
            moduleLoader.strict,
            moduleLoader.lazyImports && moduleLoader.lazyImports.propertyReadSideEffects,
            moduleLoader.lazyImports && moduleLoader.lazyImports.unknownGlobalSideEffects,
          ],
          // plugins can have different options, so this is not the best key,
          // but we cannot access the options because there is no standard API for it
          plugins: config.plugins.filter((p) => !this.ignoresFsModuleCache(p)).map((p) => p.name),
          // in case local plugins change
          // configFileDependencies also includes configFile
          configFileDependencies: config.configFileDependencies.map((file) =>
            tryReadFileSync(file),
          ),
          environment: environment.name,
          // this affects Vitest CSS plugin
          css: vitestConfig.css,
        },
        (_, value) => {
          if (typeof value === 'function' || value instanceof RegExp) {
            return value.toString()
          }
          return value
        },
      )
      // everything in the key that does not depend on the module, as one digest
      environmentHash = hash(
        'sha1',
        (process.env.NODE_ENV ?? '') + this.version + cacheConfig,
        'hex',
      )
      this.fsEnvironmentHashMap.set(environment, environmentHash)
    }

    // cached code imports optimized deps from `cacheDir` with `?v=<browserHash>`;
    // read live because the optimizer can re-run after `environmentHash` is memoized
    const depsOptimizer = environment.depsOptimizer
    const optimizerHash = depsOptimizer
      ? environment.config.cacheDir + depsOptimizer.metadata.browserHash
      : ''

    hashString += id + fileContent + environmentHash + coverageAffectsCache + optimizerHash

    const cacheKey = hash('sha1', hashString, 'hex')

    const fsResultPath = join(cacheRoot, cacheKey)
    debugMemory?.(`${c.yellow('[write]')} ${id} generated a cache in ${fsResultPath}`)
    this.saveMemoryCache(environment, id, fsResultPath)
    return fsResultPath
  }

  recordManifestModule(
    vitestConfig: ResolvedConfig,
    environment: DevEnvironment,
    url: string,
    cachePath: string,
  ): void {
    this.getManifestEntries(vitestConfig, environment)?.modules.set(url, cachePath)
  }

  recordManifestExternal(
    vitestConfig: ResolvedConfig,
    environment: DevEnvironment,
    url: string,
    externalized: string,
  ): void {
    this.getManifestEntries(vitestConfig, environment)?.externalized.set(url, externalized)
  }

  private getManifestEntries(
    vitestConfig: ResolvedConfig,
    environment: DevEnvironment,
  ): ManifestEntries | undefined {
    let entries = this.manifestEntries.get(environment)
    if (entries) {
      return entries
    }
    const cacheRoot = this.getCacheRoot(vitestConfig)
    if (cacheRoot == null) {
      return
    }
    const manifest = this.getManifest(vitestConfig, cacheRoot)
    entries = manifest.environments.get(environment.name)
    if (!entries) {
      entries = { modules: new Map(), externalized: new Map() }
      manifest.environments.set(environment.name, entries)
    }
    this.manifestEntries.set(environment, entries)
    return entries
  }

  private getManifest(vitestConfig: ResolvedConfig, cacheRoot: string): ManifestState {
    // several projects and Vitest processes can share the cache directory
    const label = (vitestConfig.name || basename(vitestConfig.root))
      .replace(/[^\w@-]+/g, '_')
      .slice(0, 50)
    const key = hash('sha1', `${vitestConfig.root}\0${vitestConfig.name}`, 'hex').slice(0, 8)
    const path = join(cacheRoot, `_manifest-${label}-${key}.json`)
    let manifest = this.manifests.get(path)
    if (!manifest) {
      manifest = { path, name: vitestConfig.name, root: vitestConfig.root, environments: new Map() }
      this.manifests.set(path, manifest)
    }
    return manifest
  }

  async writeManifests(): Promise<void> {
    await Promise.all(
      Array.from(this.manifests.values(), (manifest) => this.writeManifest(manifest)),
    )
  }

  private async writeManifest(manifest: ManifestState): Promise<void> {
    const recorded = Array.from(manifest.environments.values())
    if (recorded.every((entries) => !entries.modules.size && !entries.externalized.size)) {
      return
    }
    const loaded = manifest.content
    const content = loaded ?? (await readManifestContent(manifest.path))
    manifest.content = content

    const changes: [section: ManifestSection, environment: string, url: string, value: string][] =
      []
    for (const [environment, entries] of manifest.environments) {
      for (const section of MANIFEST_SECTIONS) {
        const values = content[section][environment]
        for (const [url, recordedValue] of entries[section]) {
          const value =
            section === 'modules'
              ? recordedValue.slice(recordedValue.lastIndexOf('/') + 1)
              : recordedValue
          if (values?.[url] !== value) {
            changes.push([section, environment, url, value])
          }
        }
        entries[section].clear()
      }
    }
    if (!changes.length) {
      return
    }

    let target = content
    if (loaded) {
      // another process can update the manifest after this one loaded it
      target = await readManifestContent(manifest.path)
      for (const section of MANIFEST_SECTIONS) {
        for (const environment in content[section]) {
          target[section][environment] = {
            ...content[section][environment],
            ...target[section][environment],
          }
        }
      }
    }
    for (const [section, environment, url, value] of changes) {
      ;(target[section][environment] ??= {})[url] = value
      // a module can switch between being inlined and externalized
      delete target[section === 'modules' ? 'externalized' : 'modules'][environment]?.[url]
    }
    manifest.content = target
    try {
      const data: CacheManifest = { name: manifest.name, root: manifest.root, ...target }
      await atomicWriteFile(manifest.path, JSON.stringify(data, null, 2))
    } catch (error) {
      manifest.content = undefined
      debugFs?.(`failed to write fs cache manifest ${manifest.path}: ${error}`)
    }
  }

  private saveMemoryCache(environment: DevEnvironment, id: string, cache: string | null) {
    let environmentKeys = this.fsCacheKeys.get(environment)
    if (!environmentKeys) {
      environmentKeys = new Map()
      this.fsCacheKeys.set(environment, environmentKeys)
    }
    environmentKeys.set(id, cache)
  }

  private getLockfileFolder(directory: string): string {
    this.lockfile ??= getLockfile(this.vitest.config.root)
    const location = hash('sha1', relative(directory, this.lockfile.dir), 'hex').slice(0, 8)
    return `${location}-${this.lockfile.hash}`
  }

  // a lockfile change can update plugins, Vite or Vitest, so the modules cached
  // for the previous lockfile content are removed before tests run
  public async removeOutdatedCaches(): Promise<void> {
    const enabled = [this.vitest.getRootProject(), ...this.vitest.projects].some(
      (p) => p.config.fsModuleCache,
    )
    if (!enabled) {
      return
    }

    if (existsSync(join(this.rootCache, LEGACY_METADATA_FILE))) {
      debugFs?.(`fs cache was cleared because it was created by an older Vitest version`)
      await this.clearCache(false).catch((error) => {
        this.vitest.logger.error(
          `failed to remove fs cache created by an older Vitest version: ${error}`,
        )
      })
      return
    }

    const removed = await Promise.all(
      this.getCacheDirectories().map(async (directory) => {
        const current = this.getLockfileFolder(directory)
        const location = current.slice(0, current.indexOf('-') + 1)
        const entries = await readdir(directory).catch(() => [])
        const outdated = entries.filter((name) => name.startsWith(location) && name !== current)
        await Promise.all(
          outdated.map((name) => {
            const path = join(directory, name)
            return removeDirectory(path).catch((error) => {
              this.vitest.logger.error(`failed to remove outdated fs cache ${path}: ${error}`)
            })
          }),
        )
        return outdated.length
      }),
    )
    if (removed.some(Boolean)) {
      this.vitest.vite.config.logger.info(`fs cache was cleared because lockfile has changed`, {
        timestamp: true,
        environment: c.yellow('[vitest]'),
      })
      debugFs?.(`fs cache was cleared because lockfile has changed`)
    }
  }
}

async function readManifestContent(path: string): Promise<ManifestContent> {
  try {
    const manifest = JSON.parse(await readFile(path, 'utf-8'))
    return { modules: manifest.modules ?? {}, externalized: manifest.externalized ?? {} }
  } catch {
    return { modules: {}, externalized: {} }
  }
}

/**
 * Performs an atomic write operation using the write-then-rename pattern.
 *
 * Why we need this:
 * - Ensures file integrity by never leaving partially written files on disk
 * - Prevents other processes from reading incomplete data during writes
 * - Particularly important for test files where incomplete writes could cause test failures
 *
 * The implementation writes to a temporary file first, then renames it to the target path.
 * This rename operation is atomic on most filesystems (including POSIX-compliant ones),
 * guaranteeing that other processes will only ever see the complete file.
 *
 * Added in https://github.com/vitest-dev/vitest/pull/7531
 */
export async function atomicWriteFile(realFilePath: string, data: string): Promise<void> {
  const dir = dirname(realFilePath)
  const tmpFilePath = join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`)

  try {
    await writeFile(tmpFilePath, data, 'utf-8')
    await rename(tmpFilePath, realFilePath)
  } finally {
    try {
      if (await stat(tmpFilePath)) {
        await unlink(tmpFilePath)
      }
    } catch {}
  }
}

async function removeDirectory(directory: string): Promise<void> {
  // parallel processes can clear the same cache at once; moving it away first
  // keeps their removal from racing with another process recreating it
  const detachedPath = `${directory}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`

  try {
    await rename(directory, detachedPath)
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return
    }
    // Windows can refuse to rename a directory with open files
    await rm(directory, { force: true, recursive: true })
    return
  }
  await rm(detachedPath, { force: true, recursive: true })
}

export interface CachedInlineModuleMeta {
  id: string
  file: string | null
  code: string
  sourceMap?: string
  mappings: boolean
  imports: CachedModuleImports
  moduleType?: ModuleType
  deps?: string[]
  dynamicDeps?: string[]
  staticMocks?: StaticMockCall[] | null
  analysis?: ModuleAnalysis
  tests?: TestCall[]
  hasCoverageData?: boolean
  coverageData?: unknown
}

export interface CachedModuleImports {
  urls: string[]
  // resolved ids that differ from the id derived from the url
  ids: Record<string, string>
}

/**
 * Generate a unique cache identifier.
 *
 * Return `false` to disable caching of the file.
 */
export interface CacheKeyIdGenerator {
  (context: CacheKeyIdGeneratorContext): string | undefined | null | false
}

export interface CacheKeyIdGeneratorContext {
  environment: DevEnvironment
  id: string
  sourceCode: string
}

// lockfile hash resolution taken from vite
// since this is experimental, we don't ask to expose it
const lockfileFormats = [
  {
    path: 'node_modules/.package-lock.json',
    checkPatchesDir: 'patches',
    manager: 'npm',
  },
  {
    // Yarn non-PnP
    path: 'node_modules/.yarn-state.yml',
    checkPatchesDir: false,
    manager: 'yarn',
  },
  {
    // Yarn v3+ PnP
    path: '.pnp.cjs',
    checkPatchesDir: '.yarn/patches',
    manager: 'yarn',
  },
  {
    // Yarn v2 PnP
    path: '.pnp.js',
    checkPatchesDir: '.yarn/patches',
    manager: 'yarn',
  },
  {
    // yarn 1
    path: 'node_modules/.yarn-integrity',
    checkPatchesDir: 'patches',
    manager: 'yarn',
  },
  {
    path: 'node_modules/.pnpm/lock.yaml',
    // Included in lockfile
    checkPatchesDir: false,
    manager: 'pnpm',
  },
  {
    path: '.rush/temp/shrinkwrap-deps.json',
    // Included in lockfile
    checkPatchesDir: false,
    manager: 'pnpm',
  },
  {
    path: 'bun.lock',
    checkPatchesDir: 'patches',
    manager: 'bun',
  },
  {
    path: 'bun.lockb',
    checkPatchesDir: 'patches',
    manager: 'bun',
  },
].sort((_, { manager }) => {
  return process.env.npm_config_user_agent?.startsWith(manager) ? 1 : -1
})
const lockfilePaths = lockfileFormats.map((l) => l.path)

interface Lockfile {
  // the folder that has the lockfile, or the Vitest root without a lockfile
  dir: string
  hash: string
}

function getLockfile(root: string): Lockfile {
  const lockfilePath = lookupFile(root, lockfilePaths)
  let dir = root
  let content = lockfilePath ? fs.readFileSync(lockfilePath, 'utf-8') : ''
  if (lockfilePath) {
    const normalizedLockfilePath = lockfilePath.replaceAll('\\', '/')
    const lockfileFormat = lockfileFormats.find((f) => normalizedLockfilePath.endsWith(f.path))!
    dir = normalizedLockfilePath.slice(0, -lockfileFormat.path.length - 1)
    if (lockfileFormat.checkPatchesDir) {
      // Default of https://github.com/ds300/patch-package
      const fullPath = join(dir, lockfileFormat.checkPatchesDir as string)
      const stat = tryStatSync(fullPath)
      if (stat?.isDirectory()) {
        content += stat.mtimeMs.toString()
      }
    }
  }
  return { dir, hash: hash('sha256', content, 'hex').substring(0, 8).padEnd(8, '_') }
}

function lookupFile(dir: string, fileNames: string[]): string | undefined {
  while (dir) {
    for (const fileName of fileNames) {
      const fullPath = join(dir, fileName)
      if (tryStatSync(fullPath)?.isFile()) {
        return fullPath
      }
    }
    const parentDir = dirname(dir)
    if (parentDir === dir) {
      return
    }

    dir = parentDir
  }
}

// Vite expands these templates into `import.meta.glob` calls
const dynamicImportTemplateRE = /\bimport\s*\(\s*`[^`]*\$\{/
const newUrlTemplateRE = /\bnew\s+URL\s*\(\s*`[^`]*\$\{[^`]*`\s*,\s*import\.meta\.url\b/

function hasGlobImport(code: string, consumer: 'client' | 'server'): boolean {
  if (code.includes('import.meta.glob')) {
    return true
  }
  if (!code.includes('${')) {
    return false
  }
  return (
    dynamicImportTemplateRE.test(code) || (consumer === 'client' && newUrlTemplateRE.test(code))
  )
}

function tryReadFileSync(file: string): string {
  try {
    return readFileSync(file, 'utf-8')
  } catch {
    return ''
  }
}

function tryStatSync(file: string): fs.Stats | undefined {
  try {
    // The "throwIfNoEntry" is a performance optimization for cases where the file does not exist
    return fs.statSync(file, { throwIfNoEntry: false })
  } catch {
    // Ignore errors
  }
}

async function readCoverageData(cachedFilePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(getCoverageDataPath(cachedFilePath), 'utf-8'))
  } catch {}
}

function getCoverageDataPath(cachedFilePath: string): string {
  return `${cachedFilePath}.coverage.json`
}
