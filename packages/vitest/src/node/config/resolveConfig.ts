import type {
  InlineConfig,
  ResolvedConfig as ResolvedViteConfig,
  Plugin as VitePlugin,
  UserConfig as ViteUserConfig,
} from 'vite'
import type { CliOptions } from '../cli/cli-api'
import type { Logger } from '../logger'
import type {
  ApiConfig,
  ConfigResolutionCaptures,
  RecordDependenciesOptions,
  ResolvedConfig,
  UserConfig,
} from '../types/config'
import type { CoverageOptions, CoverageReporterWithOptions } from '../types/coverage'
import { randomInt } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { deepClone, deepMerge, slash, toArray } from '@vitest/utils/helpers'
import { isSeed } from '@vitest/utils/random-source'
import { decodeRandomTape } from '@vitest/utils/random-tape'
import { resolveModule } from 'local-pkg'
import { join, normalize, relative, resolve } from 'pathe'
import { isDynamicPattern } from 'tinyglobby'
import c from 'tinyrainbow'
import { mergeConfig, resolveConfig as viteResolveConfig } from 'vite'
import { configFiles, defaultInspectPort } from '../../constants'
import { benchmarkConfigDefaults, configDefaults } from '../../defaults'
import { isInspectorOpen } from '../../runtime/inspector'
import { wildcardPatternToRegExp } from '../../utils/base'
import { isAgent, isCI, stdProvider } from '../../utils/env'
import { DEFAULT_SHRINK_TIME, shortenTape } from '../../utils/random'
import { getDefaultMaxWorkers, resolveMaxWorkers } from '../../utils/workers'
import { BrowserLoaderPlugin } from '../plugins/browserLoader'
import { ViteConfigPlugin } from '../plugins/config'
import { VitestCorePlugin } from '../plugins/index'
import { TestConfigPlugin } from '../plugins/testConfig'
import { normalizeUIOptions, resolveFsAllow } from '../plugins/utils'
import { resolveProjectEntries } from '../projects/resolveProjects'
import { withLabel } from '../reporters/renderers/utils'
import { BaseSequencer } from '../sequencers/BaseSequencer'
import { RandomSequencer } from '../sequencers/RandomSequencer'
import { resolveApiToken } from './apiToken'
import { PluginHarness } from './pluginHarness'

const builtinVCSProviders = new Set(['git', 'mtime'])

function resolvePath(path: string, root: string) {
  // local-pkg (mlly)'s resolveModule("./file", { paths: ["/some/root"] }) tries
  // /some/file
  // /some/file.js
  // /some/root/file
  // /some/root/file.js
  // etc.
  // but we don't want to resolve files from parent directories,
  // so we ensure passing "/" suffix such as "/some/root/"
  // https://github.com/unjs/mlly/blob/401d42983f6f3a9112658d67b0a92ba4fb1d7efa/src/resolve.ts#L104-L110
  return normalize(
    /* @__PURE__ */ resolveModule(path, { paths: [join(root, '/')] }) ?? resolve(root, path),
  )
}

export function findConfigFile(root: string): string | false {
  for (const configFile of configFiles) {
    const configPath = resolve(root, configFile)
    if (existsSync(configPath)) {
      return configPath
    }
  }
  // if not found, then there is no config to find.
  // `false` will stop vite from trying to find it again
  return false
}

function parseInspector(inspect: string | undefined | boolean | number) {
  if (typeof inspect === 'boolean' || inspect === undefined) {
    return {}
  }
  if (typeof inspect === 'number') {
    return { port: inspect }
  }

  if (/https?:\//.test(inspect)) {
    throw new Error(`Inspector host cannot be a URL. Use "host:port" instead of "${inspect}"`)
  }

  const [host, port] = inspect.split(':')
  if (!port) {
    return { host }
  }
  return { host, port: Number(port) || defaultInspectPort }
}

export function resolveApiServerConfig(
  config: UserConfig,
  defaultPort: number,
  logger: Logger,
): ApiConfig {
  const isBrowserEnabled = !!config.browser?.enabled

  let api: ApiConfig | undefined

  if (normalizeUIOptions(config.ui).enabled && !config.api) {
    api = { port: defaultPort }
  } else if (config.api === true) {
    api = { port: defaultPort }
  } else if (typeof config.api === 'number') {
    api = { port: config.api }
  }

  if (typeof config.api === 'object') {
    if (api) {
      if (config.api.port) {
        api.port = config.api.port
      }
      if (config.api.strictPort) {
        api.strictPort = config.api.strictPort
      }
      if (config.api.host) {
        api.host = config.api.host
      }
    } else {
      api = { ...config.api }
    }
  }

  if (api) {
    if (api.port == null && !api.middlewareMode) {
      api.port = defaultPort
    }
  } else {
    api = { middlewareMode: true }
  }

  if (api && isBrowserEnabled) {
    // Always force middlewareMode to false in browser mode
    api.middlewareMode = false
    // The browser server is standalone, so it always needs a port even when the
    // user didn't configure `api`/`ui` (in which case `api` defaulted above)
    if (api.port == null) {
      api.port = defaultPort
    }
  }

  // if the API server is exposed to network, disable write operations by default
  if (!api.middlewareMode && api.host && api.host !== 'localhost' && api.host !== '127.0.0.1') {
    if (api.allowWrite == null && api.allowExec == null) {
      logger.error(
        c.yellow(
          `${c.bgYellow(' WARNING ')} API server is exposed to network, disabling write and exec operations by default for security reasons. This can cause some APIs to not work as expected. Set \`browser.api.allowExec\` manually to hide this warning. See https://vitest.dev/config/api for more details.`,
        ),
      )
    }
    api.allowWrite ??= false
    api.allowExec ??= false
  } else {
    api.allowWrite ??= true
    api.allowExec ??= true
  }

  return api
}

/**
 * Records which options the user provided explicitly. Must be computed from
 * the raw user config sources BEFORE `configDefaults` is merged in - the
 * merged object cannot distinguish a default from a user-provided value.
 */
function captureProvidedOptions(
  ...sources: (UserConfig | undefined)[]
): ResolvedConfig['providedOptions'] {
  return {
    pool: sources.some((source) => source?.pool != null),
    isolate: sources.some((source) => source?.isolate != null),
    environment: sources.some((source) => source?.environment != null || source?.dom),
    fsModuleCache: sources.some(
      (source) =>
        source?.fsModuleCache != null ||
        (source?.experimental as { fsModuleCache?: boolean } | undefined)?.fsModuleCache != null,
    ),
    silent: sources.some((source) => source?.silent != null),
    maxWorkers: sources.some((source) => source?.maxWorkers != null),
    preParse: sources.some(
      (source) => source?.preParse != null || source?.experimental?.preParse != null,
    ),
  }
}

// warn only once, check one PER PROCESS, not per instance,
// that's why it's on a module-level
let warnedTypeCheck = false

/**
 * Resolve Vitest's test config for a single Vite resolved config (root or a single project).
 *
 * This is the internal single-config resolver. The top-level `resolveConfig`
 * orchestrates the full pipeline (root + projects + browser/benchmark expansion).
 *
 * `globalConfig` is the resolved root config, passed when resolving a project.
 */
export function resolveTestConfig(
  logger: Logger,
  options: UserConfig,
  viteConfig: ResolvedViteConfig,
  globalConfig?: ResolvedConfig,
  lastSeed?: string,
): ResolvedConfig {
  if (options.dom) {
    if (viteConfig.test?.environment != null && viteConfig.test!.environment !== 'happy-dom') {
      logger.warn(
        withLabel(
          'yellow',
          'Vitest',
          `Your config.test.environment ("${viteConfig.test.environment}") conflicts with --dom flag ("happy-dom"), ignoring "${viteConfig.test.environment}"`,
        ),
      )
    }

    options.environment = 'happy-dom'
  }

  // provenance must be captured from the raw options BEFORE `configDefaults`
  // is merged in - the merged object cannot distinguish a default from a
  // user-provided value; `viteConfig.test` is not resolved yet at this point,
  // the call sites assign the resolved config to it after this function returns
  const providedOptions = captureProvidedOptions(options, viteConfig.test as UserConfig | undefined)

  const resolved = deepMerge({}, configDefaults, options) as ResolvedConfig
  resolved.root = viteConfig.root
  resolved.providedOptions = providedOptions

  const uiOptions = normalizeUIOptions(options.ui)
  resolved.ui = !!uiOptions.enabled
  resolved.uiOptions = { theme: uiOptions.theme ?? 'auto' }

  // These options are resolved once for the whole run using the root config.
  // Coverage is shared by reference: each project's setup/test/config files are
  // appended to the same exclude list below, keeping them out of the report.
  if (globalConfig) {
    resolved.coverage = globalConfig.coverage
    resolved.attachmentsDir = globalConfig.attachmentsDir
    resolved.mergeReportsLabel = globalConfig.mergeReportsLabel
    resolved.watch = globalConfig.watch
  }

  const rootStats = statSync(resolved.root, { throwIfNoEntry: false })
  if (!rootStats?.isDirectory()) {
    throw new Error(`Root path does not exist or is not a directory: ${resolved.root}`)
  }

  resolved.mode ??= viteConfig.mode ?? 'test'

  if (
    resolved.retry &&
    typeof resolved.retry === 'object' &&
    typeof resolved.retry.condition === 'function'
  ) {
    logger.warn(
      c.yellow(
        'Warning: retry.condition function cannot be used inside a config file. ' +
          'Use a RegExp pattern instead, or define the function in your test file.',
      ),
    )

    resolved.retry = {
      ...resolved.retry,
      condition: undefined,
    }
  }

  if (options.pool && typeof options.pool !== 'string') {
    resolved.pool = options.pool.name
    resolved.poolRunner = options.pool
  }

  if ('poolOptions' in resolved) {
    logger.deprecate(
      '`test.poolOptions` was removed in Vitest 4. All previous `poolOptions` are now top-level options. Please, refer to the migration guide: https://v4.vitest.dev/guide/migration#pool-rework',
    )
  }

  if ('workspace' in resolved) {
    throw new Error(
      'The `test.workspace` option was removed in Vitest 4. Please, migrate to `test.projects` instead. See https://vitest.dev/guide/projects for examples.',
    )
  }

  resolved.pool ??= 'forks'

  resolved.project = toArray(resolved.project)
  resolved.provide ??= {}

  // shallow copy tags array to avoid mutating user config
  resolved.tags = [...(resolved.tags || [])]
  const definedTags = new Set<string>()
  resolved.tags.forEach((tag) => {
    if (!tag.name || typeof tag.name !== 'string') {
      throw new Error(
        `Each tag defined in "test.tags" must have a "name" property, received: ${JSON.stringify(tag)}`,
      )
    }
    if (definedTags.has(tag.name)) {
      throw new Error(
        `Tag name "${tag.name}" is already defined in "test.tags". Tag names must be unique.`,
      )
    }
    if (/\s/.test(tag.name)) {
      throw new Error(`Tag name "${tag.name}" is invalid. Tag names cannot contain spaces.`)
    }
    if (/[!()*|&]/.test(tag.name)) {
      throw new Error(
        `Tag name "${tag.name}" is invalid. Tag names cannot contain "!", "*", "&", "|", "(", or ")".`,
      )
    }
    if (/^\s*(?:and|or|not)\s*$/i.test(tag.name)) {
      throw new Error(
        `Tag name "${tag.name}" is invalid. Tag names cannot be a logical operator like "and", "or", "not".`,
      )
    }
    if (typeof tag.retry === 'object' && typeof tag.retry.condition === 'function') {
      throw new TypeError(
        `Tag "${tag.name}": retry.condition function cannot be used inside a config file. Use a RegExp pattern instead, or define the function in your test file.`,
      )
    }
    if (tag.priority != null && (typeof tag.priority !== 'number' || tag.priority < 0)) {
      throw new TypeError(`Tag "${tag.name}": priority must be a non-negative number.`)
    }
    // a kept seed and an example belong to a single test
    if ('seeds' in tag && tag.seeds != null) {
      throw new TypeError(
        `Tag "${tag.name}": a tag cannot set "seeds". Set them on the test or on its suite.`,
      )
    }
    if ('examples' in tag && tag.examples != null) {
      throw new TypeError(`Tag "${tag.name}": a tag cannot set "examples". Set them on the test.`)
    }
    definedTags.add(tag.name)
  })

  resolved.name = typeof options.name === 'string' ? options.name : options.name?.label || ''

  resolved.color = typeof options.name !== 'string' ? options.name?.color : undefined

  if (resolved.environment === 'browser') {
    throw new Error(
      `Looks like you set "test.environment" to "browser". To enable Browser Mode, use "test.browser.enabled" instead.`,
    )
  }

  resolved.benchmark = {
    ...benchmarkConfigDefaults,
    ...resolved.benchmark,
  }
  if (resolved.benchmark.provider) {
    resolved.benchmark.provider = resolvePath(resolved.benchmark.provider, resolved.root)
  }

  const inspector = resolved.inspect || resolved.inspectBrk

  resolved.inspector = {
    ...resolved.inspector,
    ...parseInspector(inspector),
    enabled: !!inspector,
    waitForDebugger: options.inspector?.waitForDebugger ?? !!resolved.inspectBrk,
    openInMainProcess: isInspectorOpen(),
  }

  if (viteConfig.base !== '/') {
    resolved.base = viteConfig.base
  }

  resolved.clearScreen = resolved.clearScreen ?? viteConfig.clearScreen ?? true

  if (options.shard) {
    if (resolved.watch) {
      throw new Error('You cannot use --shard option with enabled watch')
    }

    const [indexString, countString] = options.shard.split('/')
    const index = Math.abs(Number.parseInt(indexString, 10))
    const count = Math.abs(Number.parseInt(countString, 10))

    if (Number.isNaN(count) || count <= 0) {
      throw new Error('--shard <count> must be a positive number')
    }

    if (Number.isNaN(index) || index <= 0 || index > count) {
      throw new Error('--shard <index> must be a positive number less then <count>')
    }

    resolved.shard = { index, count }
  }

  if (resolved.standalone && !resolved.watch) {
    throw new Error(`Vitest standalone mode requires --watch`)
  }

  if (resolved.mergeReports && resolved.watch) {
    throw new Error(`Cannot merge reports with --watch enabled`)
  }

  if (resolved.fakeRandom.enableGlobally && resolved.restoreRandom) {
    throw new Error('`fakeRandom.enableGlobally` and `restoreRandom` cannot be used together.')
  }

  resolved.maxWorkers = resolved.maxWorkers
    ? resolveMaxWorkers(resolved.maxWorkers)
    : getDefaultMaxWorkers(resolved.watch)

  // `browser.fileParallelism` was replaced by the top-level `fileParallelism`. Map
  // it (only when browser is enabled, since it was a browser-only option) so
  // existing configs keep working instead of being silently ignored.
  const browserOptions = options.browser as
    | { enabled?: boolean; fileParallelism?: boolean }
    | undefined
  const browserFileParallelism = browserOptions?.enabled
    ? browserOptions.fileParallelism
    : undefined
  if (browserFileParallelism !== undefined) {
    logger.deprecate(
      '`browser.fileParallelism` is deprecated. Use the top-level `fileParallelism` option instead.',
    )
  }

  const fileParallelism = options.fileParallelism ?? browserFileParallelism ?? true

  if (!fileParallelism) {
    // ignore user config, parallelism cannot be implemented without limiting workers
    resolved.maxWorkers = 1
  }

  if (resolved.maxConcurrency === 0) {
    logger.console.warn(
      c.yellow(
        `The option "maxConcurrency" cannot be set to 0. Using default value ${configDefaults.maxConcurrency} instead.`,
      ),
    )
    resolved.maxConcurrency = configDefaults.maxConcurrency
  }

  if (resolved.inspect || resolved.inspectBrk) {
    if (resolved.maxWorkers !== 1) {
      const inspectOption = `--inspect${resolved.inspectBrk ? '-brk' : ''}`
      throw new Error(`You cannot use ${inspectOption} without "--no-file-parallelism"`)
    }
  }

  resolved.browser ??= {} as any
  const browser = resolved.browser

  if (browser.enabled) {
    const instances = browser.instances
    if (!browser.instances) {
      browser.instances = []
    }

    // The whole project shares a single browser Vite server, so every instance
    // must use the same provider. Validate that here and hoist the provider to
    // the project level so the cluster resolves one even when it is only set per
    // instance (e.g. connect mode). Because the provider is uniform, any
    // instance's server factory represents the whole project.
    const providerNames = new Set<string>()
    // It's possible to provide the same name and sneak in a different factory
    const providerFactories = new Set()
    if (browser.provider?.name) {
      providerNames.add(browser.provider.name)
      providerFactories.add(browser.provider.serverFactory)
    }
    for (const instance of browser.instances) {
      if (instance.provider?.name) {
        providerNames.add(instance.provider.name)
        providerFactories.add(instance.provider.serverFactory)
      }
    }
    if (providerNames.size > 1 || providerFactories.size > 1) {
      throw new Error(
        `All browser instances within a project must use the same provider, but found: ${[...providerNames].join(', ')}. ` +
          `Use a single provider for the project, or move the instances into separate projects.`,
      )
    }
    browser.provider ??= browser.instances.find((instance) => instance.provider)?.provider

    // use `chromium` by default when the preview provider is specified
    // for a smoother experience. if chromium is not available, it will
    // open the default browser anyway
    if (!browser.instances.length && browser.provider?.name === 'preview') {
      browser.instances = [{ browser: 'chromium' }]
    }

    if (browser.name && instances?.length) {
      // --browser=chromium filters configs to a single one
      browser.instances = browser.instances.filter((instance) => instance.browser === browser.name)

      // if `instances` were defined, but now they are empty,
      // let's throw an error because the filter is invalid
      if (!browser.instances.length) {
        throw new Error(
          [
            `"browser.instances" was set in the config, but the array is empty. Define at least one browser config.`,
            ` The "browser.name" was set to "${browser.name}" which filtered all configs (${instances.map((c) => c.browser).join(', ')}). Did you mean to use another name?`,
          ].join(''),
        )
      }
    }

    browser.instances.forEach((instance) => {
      instance.name ??= resolved.name ? `${resolved.name} (${instance.browser})` : instance.browser
    })
  }

  if (
    resolved.coverage.enabled &&
    resolved.coverage.provider === 'istanbul' &&
    resolved.experimental?.viteModuleRunner === false
  ) {
    throw new Error(
      `"Istanbul" coverage provider is not compatible with "experimental.viteModuleRunner: false". Please, enable "viteModuleRunner" or switch to "v8" coverage provider.`,
    )
  }

  if (browser.enabled && resolved.detectAsyncLeaks) {
    logger.console.warn(
      c.yellow(
        'The option "detectAsyncLeaks" is not supported in browser mode and will be ignored.',
      ),
    )
  }

  resolved.coverage.reporter = resolveCoverageReporters(resolved.coverage.reporter)
  if (isAgent) {
    // default to `skipFull` and add `text-summary` reporter when `text` reporter is used on agents
    const text = resolved.coverage.reporter.find(([name]) => name === 'text')
    const textSummary = resolved.coverage.reporter.find(([name]) => name === 'text-summary')
    if (text) {
      ;(text as any)[1] = { skipFull: true, ...(text[1] as any) }
      if (!textSummary) {
        resolved.coverage.reporter.push(['text-summary', {}])
      }
    }
  }
  // CLI options are merged into the test config
  const { sinceLastRun } = options as CliOptions
  if (options.related && (resolved.changed || sinceLastRun)) {
    const flag = sinceLastRun ? '--since-last-run' : '--changed'
    throw new Error(
      `The "${flag}" flag cannot be used with "vitest related". Use "vitest run ${flag}" to run the tests affected by the changed files, or "vitest related <files>" to run the tests affected by the given files.`,
    )
  }
  if (sinceLastRun) {
    if (resolved.cache === false) {
      throw new Error(
        'The "--since-last-run" flag requires the "cache" option to store the dependencies of the test files.',
      )
    }
    resolved.changed ||= true
    resolved.experimental ??= {} as any
    resolved.experimental.recordDependencies ||= {} as any
    resolved.experimental.vcsProvider = 'mtime'
  }
  if (resolved.coverage.changed === undefined && resolved.changed !== undefined) {
    resolved.coverage.changed = resolved.changed
  }

  if (resolved.coverage.enabled && resolved.coverage.reportsDirectory) {
    const reportsDirectory = resolve(resolved.root, resolved.coverage.reportsDirectory)

    if (reportsDirectory === resolved.root || reportsDirectory === process.cwd()) {
      throw new Error(
        `You cannot set "coverage.reportsDirectory" as ${reportsDirectory}. Vitest needs to be able to remove this directory before test run`,
      )
    }

    if (resolved.coverage.htmlDir) {
      resolved.coverage.htmlDir = resolve(resolved.root, resolved.coverage.htmlDir)
    }

    // infer default htmlDir based on builtin reporter's html output location
    if (!resolved.coverage.htmlDir) {
      const htmlReporter = resolved.coverage.reporter.find(
        ([name]) => name === 'html' || name === 'html-spa',
      )
      if (htmlReporter) {
        const [, options] = htmlReporter
        const subdir =
          options &&
          typeof options === 'object' &&
          'subdir' in options &&
          typeof options.subdir === 'string'
            ? options.subdir
            : undefined
        resolved.coverage.htmlDir = resolve(reportsDirectory, subdir || '.')
      } else {
        const lcovReporter = resolved.coverage.reporter.find(([name]) => name === 'lcov')
        if (lcovReporter) {
          resolved.coverage.htmlDir = resolve(reportsDirectory, 'lcov-report')
        }
      }
    }
  }

  if (
    resolved.coverage.enabled &&
    resolved.coverage.provider === 'custom' &&
    resolved.coverage.customProviderModule
  ) {
    resolved.coverage.customProviderModule = resolvePath(
      resolved.coverage.customProviderModule,
      resolved.root,
    )
  }

  resolved.expect ??= {}

  resolved.deps ??= {}
  resolved.deps.moduleDirectories ??= []

  resolved.deps.optimizer ??= {}
  // `deps.optimizer` is keyed by Vite environment name, so `web` is a valid
  // key when the user declares that environment themselves
  // (`vite.environments.web`) - only the Vitest 3 alias for `client` is
  // silently ignored
  if (resolved.deps.optimizer.web && !viteConfig.environments.web) {
    logger.deprecate(
      '`deps.optimizer.web` is deprecated. Use `deps.optimizer.client` instead (or `deps.optimizer.ssr` for `node` and `edge` environments).',
    )
  }
  resolved.deps.optimizer.ssr ??= {}
  resolved.deps.optimizer.ssr.enabled ??= false
  resolved.deps.optimizer.client ??= {}
  resolved.deps.optimizer.client.enabled ??= false

  resolved.deps.web ??= {}
  resolved.deps.web.transformAssets ??= true
  resolved.deps.web.transformCss ??= true
  resolved.deps.web.transformGlobPattern ??= []

  resolved.setupFiles = toArray(resolved.setupFiles || []).map((file) =>
    resolvePath(file, resolved.root),
  )
  resolved.globalSetup = toArray(resolved.globalSetup || []).map((file) =>
    resolvePath(file, resolved.root),
  )

  if (resolved.coverage.include) {
    resolved.coverage.include = resolved.coverage.include.map((pattern) => {
      if (isDynamicPattern(pattern)) {
        return pattern
      }

      // Convert patterns like ["src", "packages/server"] to ["src/**", "packages/server/**"]
      return pattern.endsWith('/') ? `${pattern}**` : `${pattern}/**`
    })
  }

  // Add hard-coded default coverage exclusions. These cannot be overridden by user config.
  // Override original exclude array for cases where user re-uses same object in test.exclude.
  resolved.coverage.exclude = [
    ...resolved.coverage.exclude,

    // Exclude setup files
    ...resolved.setupFiles.map(
      (file) => `${resolved.coverage.allowExternal ? '**/' : ''}${relative(resolved.root, file)}`,
    ),

    // Exclude test files
    ...resolved.include.filter((pattern) => !pattern.startsWith('!')),

    // Configs
    resolved.config && slash(resolved.config),
    ...configFiles,

    // Vite internal
    '**/virtual:*',
    '**/__x00__*',

    '**/node_modules/**',
  ].filter((pattern) => typeof pattern === 'string')

  if (resolved.cliExclude) {
    resolved.exclude.push(...resolved.cliExclude)
  }

  if (resolved.runner) {
    resolved.runner = resolvePath(resolved.runner, resolved.root)
  }

  resolved.attachmentsDir = resolve(resolved.root, resolved.attachmentsDir ?? '.vitest/attachments')

  if (resolved.snapshotEnvironment) {
    resolved.snapshotEnvironment = resolvePath(resolved.snapshotEnvironment, resolved.root)
  }

  resolved.testNamePattern = resolved.testNamePattern
    ? resolved.testNamePattern instanceof RegExp
      ? resolved.testNamePattern
      : new RegExp(resolved.testNamePattern)
    : undefined

  if (resolved.snapshotFormat && 'plugins' in resolved.snapshotFormat) {
    ;(resolved.snapshotFormat as any).plugins = []
    // TODO: support it via separate config (like DiffOptions) or via `Function.toString()`
    if (typeof resolved.snapshotFormat.compareKeys === 'function') {
      throw new TypeError(`"snapshotFormat.compareKeys" function is not supported.`)
    }
  }

  const UPDATE_SNAPSHOT = resolved.update || process.env.UPDATE_SNAPSHOT
  resolved.snapshotOptions = {
    expand: resolved.expandSnapshotDiff ?? false,
    snapshotFormat: resolved.snapshotFormat || {},
    updateSnapshot:
      UPDATE_SNAPSHOT === 'all' || UPDATE_SNAPSHOT === 'new' || UPDATE_SNAPSHOT === 'none'
        ? UPDATE_SNAPSHOT
        : isCI && !UPDATE_SNAPSHOT
          ? 'none'
          : UPDATE_SNAPSHOT
            ? 'all'
            : 'new',
    resolveSnapshotPath: options.resolveSnapshotPath,
    // resolved inside the worker
    snapshotEnvironment: null as any,
  }

  resolved.snapshotSerializers ??= []
  resolved.snapshotSerializers = resolved.snapshotSerializers.map((file) =>
    resolvePath(file, resolved.root),
  )

  if (options.resolveSnapshotPath) {
    delete (resolved as any).resolveSnapshotPath
  }

  resolved.execArgv ??= []
  resolved.pool ??= 'threads'

  if (
    resolved.pool === 'vmForks' ||
    resolved.pool === 'vmThreads' ||
    resolved.pool === 'typescript'
  ) {
    resolved.isolate = false
  }

  // `browser.isolate` was replaced by the top-level `isolate` option. Map it
  // (only when browser is enabled, since it was a browser-only option) so
  // existing configs keep working instead of silently falling back to the
  // isolated default (which is much slower).
  const browserIsolate = browser.enabled ? (browser as { isolate?: boolean }).isolate : undefined
  if (browserIsolate !== undefined) {
    logger.deprecate('`browser.isolate` is deprecated. Use the top-level `isolate` option instead.')
    if (options.isolate === undefined) {
      resolved.isolate = browserIsolate
    }
  }

  if (process.env.VITEST_MAX_WORKERS) {
    resolved.maxWorkers = Number.parseInt(process.env.VITEST_MAX_WORKERS)
    resolved.providedOptions.maxWorkers = true
  }

  if (typeof resolved.diff === 'string') {
    resolved.diff = resolvePath(resolved.diff, resolved.root)
  }

  if (options.related) {
    resolved.related = toArray(options.related).map((file) => resolve(resolved.root, file))
  }

  /*
   * Reporters can be defined in many different ways:
   * { reporter: 'json' }
   * { reporter: { onFinish() { method() } } }
   * { reporter: ['json', { onFinish() { method() } }] }
   * { reporter: [[ 'json' ]] }
   * { reporter: [[ 'json' ], 'html'] }
   * { reporter: [[ 'json', { outputFile: 'test.json' } ], 'html'] }
   */
  if (resolved.reporters) {
    if (!Array.isArray(resolved.reporters)) {
      // Reporter name, e.g. { reporters: 'json' }
      if (typeof resolved.reporters === 'string') {
        resolved.reporters = [[resolved.reporters, {}]]
      }
      // Inline reporter e.g. { reporters: { onFinish() { method() } } }
      else {
        resolved.reporters = [resolved.reporters]
      }
    }
    // It's an array of reporters
    else {
      const reporters = resolved.reporters
      resolved.reporters = []

      for (const reporter of reporters) {
        if (Array.isArray(reporter)) {
          // Reporter with options, e.g. { reporters: [ [ 'json', { outputFile: 'test.json' } ] ] }
          resolved.reporters.push([reporter[0], (reporter[1] as Record<string, unknown>) || {}])
        } else if (typeof reporter === 'string') {
          // Reporter name in array, e.g. { reporters: ["html", "json"]}
          resolved.reporters.push([reporter, {}])
        } else {
          // Inline reporter, e.g. { reporter: [{ onFinish() { method() } }] }
          resolved.reporters.push(reporter)
        }
      }
    }
  } else {
    resolved.reporters = []
  }

  // it is passed down as "vitest --reporter ../reporter.js"
  const reportersFromCLI = options.reporter

  const cliReporters = toArray(reportersFromCLI || []).map((reporter: string) => {
    // ./reporter.js || ../reporter.js, but not .reporters/reporter.js
    if (/^\.\.?\//.test(reporter)) {
      return resolve(process.cwd(), reporter)
    }
    return reporter
  })

  if (cliReporters.length) {
    // When CLI reporters are specified, preserve options from config file
    const configReportersMap = new Map<string, Record<string, unknown>>()

    // Build a map of reporter names to their options from the config
    for (const reporter of resolved.reporters) {
      if (Array.isArray(reporter)) {
        const [reporterName, reporterOptions] = reporter
        if (typeof reporterName === 'string') {
          configReportersMap.set(reporterName, reporterOptions as Record<string, unknown>)
        }
      }
    }

    resolved.reporters = Array.from(new Set(toArray(cliReporters)))
      .filter(Boolean)
      .map((reporter) => [reporter, configReportersMap.get(reporter) || {}])
  }

  // only the root resolves the label; projects receive the root's value above
  if (!globalConfig) {
    resolved.mergeReportsLabel = process.env.VITEST_BLOB_LABEL
    for (const reporter of resolved.reporters) {
      if (Array.isArray(reporter) && reporter[0] === 'blob') {
        const options = reporter[1] as any
        if (options && typeof options.label === 'string') {
          resolved.mergeReportsLabel = options.label
        }
      }
    }
  }

  if (resolved.changed) {
    resolved.passWithNoTests ??= true
  }

  if (resolved.browser.enabled) {
    // browser mode renders real CSS in the page
    resolved.css = true
  }
  resolved.css ??= {}
  if (typeof resolved.css === 'object') {
    resolved.css.modules ??= {}
    resolved.css.modules.classNameStrategy ??= 'stable'
  }

  if (resolved.cache !== false) {
    // projects inherit the root option, so only the root config warns
    if (!globalConfig && resolved.cache && typeof resolved.cache.dir === 'string') {
      logger.deprecate(
        `"cache.dir" is deprecated and has no effect. Use Vite's "cacheDir" instead if you want to change the cache directory. Note that the cache is written to "cacheDir/vitest".`,
      )
    }

    resolved.cache = { dir: viteConfig.cacheDir }
  }

  resolved.sequence ??= {} as any
  if (resolved.sequence.shuffle && typeof resolved.sequence.shuffle === 'object') {
    const { files, tests } = resolved.sequence.shuffle
    resolved.sequence.sequencer ??= files ? RandomSequencer : BaseSequencer
    resolved.sequence.shuffle = tests
  }
  if (!resolved.sequence?.sequencer) {
    // CLI flag has higher priority
    resolved.sequence.sequencer = resolved.sequence.shuffle ? RandomSequencer : BaseSequencer
  }
  resolved.sequence.groupOrder ??= 0
  resolved.sequence.hooks ??= 'stack'
  if (globalConfig) {
    resolved.seed = globalConfig.seed
    resolved.replaySeed = globalConfig.replaySeed
    resolved.shrink = globalConfig.shrink
    resolved.shrinkFromCli = globalConfig.shrinkFromCli
    resolved.replayTape = globalConfig.replayTape
  } else {
    // projects inherit the root option, so only the root config warns
    if (options.sequence?.seed != null) {
      logger.deprecate('`sequence.seed` is deprecated. Use the top-level `seed` option instead.')
    }
    const seed = options.seed ?? options.sequence?.seed
    resolved.seed = seed != null ? resolveSeed(seed) : (lastSeed ?? createRandomSeed())

    const replay = resolveReplaySeed(options as CliOptions)
    resolved.replaySeed = replay?.seed
    resolved.replayTape = replay?.tape
    resolved.shrink = resolveShrink(options.shrink)
  }

  resolved.typecheck = {
    ...configDefaults.typecheck,
    ...resolved.typecheck,
  }

  resolved.typecheck ??= {} as any
  resolved.typecheck.enabled ??= false

  if (
    resolved.typecheck.enabled &&
    !warnedTypeCheck &&
    !process.env.VITEST_DISABLE_EXPERIMENTAL_LOG
  ) {
    warnedTypeCheck = true
    logger.console.warn(
      c.yellow(
        "Testing types with tsc and vue-tsc is an experimental feature.\nBreaking changes might not follow SemVer, please pin Vitest's version when using it.",
      ),
    )
  }

  resolved.browser.enabled ??= false
  resolved.browser.headless ??= isCI
  // disable in headless mode by default, and if CI is detected
  resolved.browser.ui ??= resolved.browser.headless === true ? false : !isCI
  resolved.browser.commands ??= {}
  resolved.browser.detailsPanelPosition ??= 'right'
  if (resolved.browser.screenshotDirectory) {
    resolved.browser.screenshotDirectory = resolve(
      resolved.root,
      resolved.browser.screenshotDirectory,
    )
  }

  if (resolved.inspector.enabled) {
    resolved.browser.trackUnhandledErrors ??= false
  }

  resolved.browser.viewport ??= {} as any
  resolved.browser.viewport.width ??= 414
  resolved.browser.viewport.height ??= 896

  resolved.browser.locators ??= {} as any
  resolved.browser.locators.testIdAttribute ??= 'data-testid'
  resolved.browser.locators.exact ??= true
  resolved.browser.locators.errorFormat ??= 'all'

  if (typeof resolved.browser.provider === 'string') {
    const source = `@vitest/browser-${resolved.browser.provider}`
    throw new TypeError(
      'The `browser.provider` configuration was changed to accept a factory instead of a string. ' +
        `Add an import of "${resolved.browser.provider}" from "${source}" instead. See: https://vitest.dev/config/browser/provider`,
    )
  }

  const isPreview = resolved.browser.provider?.name === 'preview'

  if (!isPreview && resolved.browser.enabled && stdProvider === 'stackblitz') {
    throw new Error(
      `stackblitz environment does not support the ${resolved.browser.provider?.name} provider. Please, use "@vitest/browser-preview" instead.`,
    )
  }
  if (isPreview && resolved.browser.screenshotFailures === true) {
    console.warn(
      c.yellow(
        [
          `Browser provider "preview" doesn't support screenshots, `,
          `so "browser.screenshotFailures" option is forcefully disabled. `,
          `Set "browser.screenshotFailures" to false or remove it from the config to suppress this warning.`,
        ].join(''),
      ),
    )
    resolved.browser.screenshotFailures = false
  } else {
    resolved.browser.screenshotFailures ??= !isPreview && !resolved.browser.ui
  }
  if (resolved.browser.provider && resolved.browser.provider.options == null) {
    resolved.browser.provider.options = {}
  }

  if ('api' in resolved.browser) {
    logger.deprecate('`test.browser.api` was deprecated in Vitest 5. Use `test.api` instead.')
  }

  // enable includeTaskLocation by default in UI mode
  if (resolved.browser.enabled) {
    if (resolved.browser.ui) {
      resolved.includeTaskLocation ??= true
    }
  } else if (resolved.ui) {
    resolved.includeTaskLocation ??= true
  }

  if (typeof resolved.browser.trace === 'string' || !resolved.browser.trace) {
    resolved.browser.trace = { mode: resolved.browser.trace || 'off' }
  }

  const traceView = resolved.browser.traceView
  const traceViewOptions = typeof traceView === 'object' ? traceView : undefined
  if (traceViewOptions?.enabled != null) {
    logger.deprecate(
      '`browser.traceView.enabled` is deprecated. Use `browser.traceView.mode` instead.',
    )
  }
  const traceViewMode =
    typeof traceView === 'string'
      ? traceView
      : typeof traceView === 'object'
        ? (traceView.mode ??
          (traceView.enabled === undefined ? 'failure-only' : traceView.enabled ? 'on' : 'off'))
        : traceView === undefined
          ? 'failure-only'
          : traceView
            ? 'on'
            : 'off'
  resolved.browser.traceView = {
    enabled: traceViewMode !== 'off',
    mode: traceViewMode,
    recordCanvas: traceViewOptions?.recordCanvas ?? false,
    inlineImages: traceViewOptions?.inlineImages ?? false,
    ariaSnapshot: traceViewOptions?.ariaSnapshot ?? true,
  }
  if (resolved.browser.enabled && resolved.browser.traceView.mode === 'on') {
    resolved.browser.detailsPanelPosition = 'bottom'
  }
  if (resolved.browser.trace.tracesDir != null) {
    resolved.browser.trace.tracesDir = resolvePath(resolved.browser.trace.tracesDir, resolved.root)
  }

  const htmlReporter = toArray(resolved.reporters).some((reporter) => {
    if (Array.isArray(reporter)) {
      return reporter[0] === 'html'
    }

    return false
  })

  if (htmlReporter) {
    resolved.includeTaskLocation ??= true
  }

  resolved.server ??= {}
  resolved.server.deps ??= {}

  // projects inherit the root option, so they warn only when they set it themselves
  if (resolved.server.debug && (!globalConfig || !globalConfig.server.debug)) {
    logger.deprecate(
      '`server.debug` is deprecated and has no effect. To inspect or edit the transformed code, look up the module in the `fsModuleCache` manifest: https://vitest.dev/config/fsmodulecache#manifest',
    )
  }

  resolved.testTimeout ??= resolved.browser.enabled ? 15_000 : 5_000
  resolved.hookTimeout ??= resolved.browser.enabled ? 30_000 : 10_000

  resolved.experimental ??= {} as any
  resolved.sharedViteServer ??= true

  const legacyOpenTelemetry = resolved.experimental.openTelemetry
  if (legacyOpenTelemetry) {
    // projects inherit the root option, so they warn only when they set it themselves
    if (!globalConfig?.experimental.openTelemetry) {
      logger.deprecate(
        '`experimental.openTelemetry` is deprecated. Use the top-level `openTelemetry` option instead.',
      )
    }
    resolved.openTelemetry = { ...legacyOpenTelemetry, ...resolved.openTelemetry }
  }
  if (!globalConfig && resolved.experimental.preParse != null) {
    logger.deprecate(
      '`experimental.preParse` is deprecated. Use the top-level `preParse` option instead.',
    )
    resolved.preParse ??= resolved.experimental.preParse
  }
  if (resolved.openTelemetry?.sdkPath) {
    const sdkPath = resolve(resolved.root, resolved.openTelemetry.sdkPath)
    resolved.openTelemetry.sdkPath = pathToFileURL(sdkPath).toString()
  }
  if (resolved.openTelemetry?.browserSdkPath) {
    resolved.openTelemetry.browserSdkPath = resolve(
      resolved.root,
      resolved.openTelemetry.browserSdkPath,
    )
  }

  const legacyImportDurations = resolved.experimental.importDurations
  // projects inherit the root option, so they warn only when they set it themselves
  if (legacyImportDurations && !globalConfig?.experimental.importDurations) {
    logger.deprecate(
      '`experimental.importDurations` is deprecated. Use the top-level `importDurations` option instead.',
    )
  }
  const importDurations: NonNullable<UserConfig['importDurations']> = deepMerge(
    {},
    legacyImportDurations ?? {},
    options.importDurations ?? {},
  )
  const print = importDurations.print ?? false
  const failOnDanger = importDurations.failOnDanger ?? false
  resolved.importDurations = {
    print,
    failOnDanger,
    limit: importDurations.limit ?? (print || failOnDanger || resolved.ui ? 10 : 0),
    thresholds: {
      warn: importDurations.thresholds?.warn ?? 100,
      danger: importDurations.thresholds?.danger ?? 500,
    },
  }

  const diagnostics =
    (resolved.experimental.diagnostics as
      | boolean
      | {
          isolate?: boolean
          environment?: boolean
          import?: boolean
          transform?: boolean
          preParse?: boolean
        }
      | undefined) ?? true
  resolved.experimental.diagnostics =
    typeof diagnostics === 'boolean'
      ? {
          isolate: diagnostics,
          environment: diagnostics,
          import: diagnostics,
          transform: diagnostics,
          preParse: diagnostics,
        }
      : {
          isolate: diagnostics.isolate ?? true,
          environment: diagnostics.environment ?? true,
          import: diagnostics.import ?? true,
          transform: diagnostics.transform ?? true,
          preParse: diagnostics.preParse ?? true,
        }

  const recordDependencies = resolved.experimental.recordDependencies as
    | boolean
    | RecordDependenciesOptions
    | undefined
  const recordOptions = typeof recordDependencies === 'object' ? recordDependencies : {}
  resolved.experimental.recordDependencies = !!recordDependencies && {
    fs: recordOptions.fs ?? true,
    childProcess: recordOptions.childProcess ?? true,
    workerThreads: recordOptions.workerThreads ?? true,
  }

  if (
    typeof resolved.experimental.vcsProvider === 'string' &&
    !builtinVCSProviders.has(resolved.experimental.vcsProvider)
  ) {
    resolved.experimental.vcsProvider = resolvePath(
      resolved.experimental.vcsProvider,
      resolved.root,
    )
  }

  // `experimental.fsModuleCache` / `experimental.fsModuleCachePath` were promoted to
  // the top-level `fsModuleCache` / `fsModuleCachePath` options.
  const legacyExperimental = options.experimental as
    | { fsModuleCache?: boolean; fsModuleCachePath?: string }
    | undefined
  if (legacyExperimental?.fsModuleCache != null) {
    logger.deprecate(
      '`experimental.fsModuleCache` is deprecated. Use the top-level `fsModuleCache` option instead.',
    )
    if (options.fsModuleCache === undefined) {
      resolved.fsModuleCache = legacyExperimental.fsModuleCache
    }
  }
  if (legacyExperimental?.fsModuleCachePath != null) {
    logger.deprecate(
      '`experimental.fsModuleCachePath` is deprecated. Use the top-level `fsModuleCachePath` option instead.',
    )
    if (options.fsModuleCachePath === undefined) {
      resolved.fsModuleCachePath = legacyExperimental.fsModuleCachePath
    }
  }
  // the config and the CLI take priority over the environment
  const fsModuleCacheEnv = process.env.VITEST_FS_MODULE_CACHE
  if (resolved.fsModuleCache == null && fsModuleCacheEnv) {
    resolved.fsModuleCache = fsModuleCacheEnv !== 'false' && fsModuleCacheEnv !== '0'
    resolved.providedOptions.fsModuleCache = true
  }
  resolved.fsModuleCache ??= true
  const fsModuleCachePath = resolved.fsModuleCachePath || process.env.VITEST_FS_MODULE_CACHE_PATH
  if (fsModuleCachePath) {
    resolved.fsModuleCachePath = resolve(resolved.root, fsModuleCachePath)
  }

  return resolved
}

/**
 * Captures `config.test` before any Vitest plugin modifies it. Inline projects
 * that share this config's Vite server resolve against the captured value
 * instead of re-executing the config file (`sharedViteServer`).
 *
 * Must be the first inline plugin. The consumer must clear
 * `captures.rawTestConfig` after storing it because the server retains the plugin.
 */
export function CaptureRawTestConfig(
  captures: ConfigResolutionCaptures,
  capture: boolean | undefined,
): VitePlugin {
  return {
    name: 'vitest:capture-raw-test-config',
    enforce: 'pre',
    config: {
      order: 'pre',
      handler(config) {
        if (!(capture ?? config.test?.sharedViteServer ?? true)) {
          return
        }
        const { projects, ...test } = (config.test ?? {}) as UserConfig
        // the captured config is only read when this config's inline
        // projects are resolved; without `projects` there is nothing to
        // read it (`injectTestProjects` then resolves through Vite instead)
        if (projects === undefined) {
          return
        }
        // cloned so mutations from later hooks and from the test-config
        // resolution never reach the captured value; `projects` is left out
        // because it is never inherited and can be the largest part of the config
        captures.rawTestConfig = deepClone(test) as UserConfig
      },
    },
  }
}

function resolveConfigPath(root: string, options: UserConfig) {
  if (options.config === false) {
    return false
  }
  if (options.config) {
    return resolveModule(options.config, { paths: [root] }) ?? resolve(root, options.config)
  }
  return findConfigFile(root)
}

export async function resolveConfig(
  options: UserConfig = {},
  viteOverrides: ViteUserConfig = {},
  pluginsHarness: PluginHarness = new PluginHarness(),
  cliFilters: string[] = [],
): Promise<ResolvedViteConfig> {
  // We clone CLI Options and Vite overrides to reuse when a watch mode is triggered.
  const cliOptionsCopy = deepMerge({}, options) as UserConfig
  const viteOverridesCopy = deepMerge({}, viteOverrides) as ViteUserConfig
  const configPath = resolveConfigPath(
    // try to find the config relative to `--root` or process.cwd()
    resolve(options.root || process.cwd()),
    options,
  )
  options.config = configPath

  const captures: ConfigResolutionCaptures = {}
  const inlineConfig: InlineConfig = mergeConfig(
    {
      configFile: configPath,
      configLoader: options.configLoader,
      mode: options.mode || 'test',
      plugins: [
        // the capture hook runs before `vitest:config:cli`, so `--sharedViteServer`
        // has to be passed directly instead of being read from `config.test`
        CaptureRawTestConfig(captures, cliOptionsCopy.sharedViteServer),
        ...TestConfigPlugin(pluginsHarness, captures, cliOptionsCopy),
        ...ViteConfigPlugin(pluginsHarness),
        ...VitestCorePlugin(pluginsHarness),
        ...BrowserLoaderPlugin(captures, pluginsHarness),
      ],
    } satisfies InlineConfig,
    viteOverrides,
  )

  const rootViteConfig = await viteResolveConfig(inlineConfig, 'serve')

  const rootOptions = (rootViteConfig.test as UserConfig | undefined) || {}
  const rootConfig = resolveTestConfig(
    pluginsHarness.logger,
    rootOptions,
    rootViteConfig,
    undefined,
    pluginsHarness._lastSeed ??
      (await readLastFailedSeed(pluginsHarness, rootOptions, rootViteConfig)),
  )
  rootViteConfig.test = rootConfig

  rootViteConfig.server.fs.allow.push(
    ...resolveFsAllow(rootViteConfig.root, rootViteConfig.configFile),
  )

  // the server has been created, we don't need to override vite.server options
  const { token, tokenCreated } = resolveApiToken(rootViteConfig.root)
  rootConfig.api.token = token
  rootConfig.api.tokenCreated = tokenCreated

  if (rootConfig.ui && rootConfig.open) {
    // Note: `tokenCreated` is only an approximation of "the browser is not
    // authenticated yet". If the user clears cookies while the token file
    // persists, the clean URL will block until they re-open the `?token=`
    // URL printed in the terminal.
    if (rootConfig.api.tokenCreated) {
      // First run that generated the token: no browser holds the auth
      // cookie yet, so open the authenticated URL to set it. A new tab
      // here is fine since no clean-URL tab exists to reuse.
      const url = new URL(rootConfig.uiBase, 'http://localhost')
      url.searchParams.set('token', rootConfig.api.token)
      rootViteConfig.server.open = `${url.pathname}${url.search}`
    } else {
      // Subsequent runs: open the clean UI base URL (without `?token=`)
      // rather than the authenticated URL printed by the logger. On macOS,
      // `openBrowser` reuses an existing tab whose URL matches via substring
      // and reloads it (Vite's `bin/openChrome.js`). Since the 302 redirect
      // strips the token, an already-authenticated tab lives at the clean
      // URL, so opening the clean URL matches and reloads it; opening the
      // token URL would never match and would spawn a new tab on every
      // restart.
      rootViteConfig.server.open = rootConfig.uiBase
    }
  }

  if (rootConfig.replaySeed && cliOptionsCopy.repeats != null) {
    pluginsHarness.logger.warn(
      withLabel(
        'yellow',
        'Vitest',
        `"--repeats" has no effect with "--replay-seed". Each selected test runs 1 time with the replay seed.`,
      ),
    )
  }

  rootConfig.cliOptions = cliOptionsCopy
  // a plain `--shrink` only turns the search on, so the time limit of a test still applies
  rootConfig.shrinkFromCli =
    cliOptionsCopy.shrink === false || typeof cliOptionsCopy.shrink === 'number'
  rootConfig.viteOverrides = viteOverridesCopy
  rootConfig._browserContribution = captures.browserContribution
  rootConfig._cliFilters = cliFilters
  // projects never inherit `tagsFilter` and `browser` from the programmatic
  // config (see `inheritRootViteOverrides`), so remove them from the base too
  if (captures.rawTestConfig) {
    const overridesTest = (viteOverridesCopy as ViteUserConfig).test as UserConfig | undefined
    if (overridesTest?.tagsFilter !== undefined) {
      delete captures.rawTestConfig.tagsFilter
    }
    if (overridesTest?.browser !== undefined) {
      delete captures.rawTestConfig.browser
    }
  }
  // the root keeps the config for the whole session so `injectTestProjects`
  // can resolve shared-server projects at any point
  rootConfig._rawTestConfig = captures.rawTestConfig
  rootConfig._moduleRunnerOptions = captures.moduleRunnerOptions
  // `captures` lives as long as the server that keeps its plugins,
  // so it should not hold onto the config
  captures.rawTestConfig = undefined

  rootConfig.resolvedProjects = await resolveProjectEntries(
    pluginsHarness,
    rootViteConfig,
    rootConfig,
    rootConfig.projects,
  )

  return rootViteConfig
}

export function resolveCoverageReporters(
  configReporters: NonNullable<CoverageOptions['reporter']>,
): CoverageReporterWithOptions[] {
  // E.g. { reporter: "html" }
  if (!Array.isArray(configReporters)) {
    return [[configReporters, {}]]
  }

  const resolvedReporters: CoverageReporterWithOptions[] = []

  for (const reporter of configReporters) {
    if (Array.isArray(reporter)) {
      // E.g. { reporter: [ ["html", { skipEmpty: true }], ["lcov"], ["json", { file: "map.json" }] ]}
      resolvedReporters.push([reporter[0], (reporter[1] as Record<string, unknown>) || {}])
    } else {
      // E.g. { reporter: ["html", "json"]}
      resolvedReporters.push([reporter, {}])
    }
  }

  return resolvedReporters
}

export function matchesProjectFilter(projects: string[], name: string): boolean {
  // no filters applied, any project can be included
  if (!projects.length) {
    return true
  }
  if (isExcludedByProjectFilter(projects, name)) {
    return false
  }
  const positives = projects.filter((project) => !project.startsWith('!'))
  return (
    !positives.length ||
    positives.some((project) => {
      return wildcardPatternToRegExp(project).test(name)
    })
  )
}

export function isExcludedByProjectFilter(projects: string[], name: string): boolean {
  if (!projects.length) {
    return false
  }

  return projects.some((project) => {
    if (!project.startsWith('!')) {
      return false
    }
    const positivePattern = project.slice(1)
    return wildcardPatternToRegExp(positivePattern).test(name)
  })
}

function resolveSeed(seed: unknown): string {
  if (seed === 'random') {
    return createRandomSeed()
  }
  if (typeof seed === 'string' && seed.trim() !== '') {
    return seed
  }
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return String(seed)
  }
  throw new TypeError(
    `The "seed" option must be a non-empty string or a finite number, received ${typeof seed === 'number' ? seed : JSON.stringify(seed)}.`,
  )
}

function resolveShrink(shrink: unknown): number | undefined {
  if (shrink == null || shrink === false) {
    return undefined
  }
  const time = shrink === true ? DEFAULT_SHRINK_TIME : shrink
  if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0) {
    throw new TypeError(
      `The "shrink" option expects a boolean or a time limit in milliseconds, received ${JSON.stringify(shrink)}.`,
    )
  }
  return time
}

// `<seed>:<tape>` replays the smaller input that a search found
function resolveReplaySeed({
  replaySeed,
}: CliOptions): { seed: string; tape: string | undefined } | undefined {
  if (replaySeed == null) {
    return undefined
  }
  const separator = typeof replaySeed === 'string' ? replaySeed.indexOf(':') : -1
  const seed = separator === -1 ? replaySeed : replaySeed.slice(0, separator)
  const tape = separator === -1 ? undefined : replaySeed.slice(separator + 1).trim()
  if (!isSeed(seed)) {
    throw new TypeError(
      `The "--replay-seed" flag must have 16 hexadecimal digits, received ${JSON.stringify(typeof replaySeed === 'string' ? shortenTape(replaySeed) : replaySeed)}.`,
    )
  }
  if (tape !== undefined && !decodeRandomTape(tape)) {
    throw new TypeError(
      `The "--replay-seed" flag received a tape that is not valid: ${JSON.stringify(shortenTape(tape))}.`,
    )
  }
  return { seed: seed.toLowerCase(), tape }
}

// `--last-failed` reuses the seed of the failed tests, so a failure that depends on the seed fails again
async function readLastFailedSeed(
  harness: PluginHarness,
  options: UserConfig,
  viteConfig: ResolvedViteConfig,
): Promise<string | undefined> {
  if (!(options as CliOptions).lastFailed || options.cache === false) {
    return undefined
  }
  const results = harness._getResults(viteConfig.cacheDir)
  await results.read()
  return results.failedSeed
}

function createRandomSeed(): string {
  return String(randomInt(2 ** 48 - 1))
}
