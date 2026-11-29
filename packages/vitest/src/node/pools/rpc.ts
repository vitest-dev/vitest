import type { DevEnvironment, EnvironmentModuleNode, FetchResult } from 'vite'
import type { FetchFunctionOptions } from 'vite/module-runner'
import type { FetchCachedFileSystemResult } from '../../types/general'
import type { RuntimeRPC } from '../../types/rpc'
import type { OTELCarrier } from '../../utils/traces'
import type { LinkSession } from '../environments/linkedGraph'
import type { StaticMockedModules } from '../environments/staticMocks'
import type { TestProject } from '../project'
import type { ResolveSnapshotPathHandlerContext } from '../types/config'
import { fileURLToPath } from 'node:url'
import { cleanUrl } from '@vitest/utils/helpers'
import { isBuiltin, toBuiltin } from '../../utils/modules'
import {
  acknowledgeResponses,
  createLinkSession,
  fetchLinkedModuleGraph,
} from '../environments/linkedGraph'
import { getModuleSideEffectsResolver } from '../environments/moduleSideEffects'
import { normalizeResolvedIdToUrl } from '../environments/normalizeUrl'
import { getReplacedModules, getStaticMocks, resolveStaticMocks } from '../environments/staticMocks'
import { handleRollupError } from '../environments/transformService'

interface MethodsOptions {
  cacheFs?: boolean
  // do not report files
  collect?: boolean
}

// externalize verdicts served during this session, shared with fresh workers
// via `fetchWarmModules`. Only verdicts for already-resolved urls are stored:
// an unresolved specifier (a runtime-variable dynamic import of a bare name)
// resolves through the requesting environment's plugin container, so its
// verdict is importer-specific and cannot be shared.
// Keyed by the DevEnvironment, not the server: a leading-slash url still
// resolves to its id through that environment's plugin container, so a plugin
// that resolves conditionally (e.g. on `this.environment`) can externalize the
// same url in one environment and inline it in another — sharing the verdict
// across environments would serve the wrong one. Per-environment keying also
// drops the verdicts on a server restart, since environments are recreated.
const warmExternals = new WeakMap<DevEnvironment, Record<string, FetchResult>>()

export function createMethodsRPC(
  project: TestProject,
  methodsOptions: MethodsOptions = {},
): RuntimeRPC {
  const vitest = project.vitest
  const cacheFs = methodsOptions.cacheFs ?? false
  project.vitest.state.metadata[project.name] ??= {
    duration: {},
  }

  // the module graphs of the linkers in this worker
  const linkSessions = new Map<string, LinkSession>()
  const fsCache = project.vitest.cache._modules
  const externalStore = {
    get: (file: string) => fsCache.getLinkExternal(file),
    set: (file: string, topLevelAwait: boolean) => fsCache.saveLinkExternal(file, topLevelAwait),
  }

  function getEnvironment(environmentName: string): DevEnvironment {
    const environment = project.vite.environments[environmentName]
    if (!environment) {
      throw new Error(`The environment ${environmentName} was not defined in the Vite config.`)
    }
    return environment
  }

  async function fetchModule(
    url: string,
    importer: string | undefined,
    environment: DevEnvironment,
    options?: FetchFunctionOptions,
    otelCarrier?: OTELCarrier,
    // per-module durations are only recorded for direct worker fetches: the
    // graph prewarm fetches whole levels concurrently, so its per-module wall
    // times measure the queue position, not the module's own transform cost
    accountModuleDuration = true,
  ): Promise<FetchResult | FetchCachedFileSystemResult> {
    const state = project.vitest.state
    const start = performance.now()

    return await project._transformService
      .fetch(url, importer, environment, cacheFs, options, otelCarrier)
      .then((result) => {
        const metadata = state.metadata[project.name]
        if ('externalize' in result) {
          // builtins and network urls are already resolved inside the worker
          // without a round-trip, only module externalizations are worth sharing
          if (result.type === 'module' && url[0] === '/') {
            let externals = warmExternals.get(environment)
            if (!externals) {
              externals = Object.create(null) as Record<string, FetchResult>
              warmExternals.set(environment, externals)
            }
            externals[url] = result
          }
        }
        if (accountModuleDuration) {
          const duration = performance.now() - start
          metadata.duration[url] ??= []
          metadata.duration[url].push(duration)
        }
        return result
      })
  }

  return {
    async fetch(url, importer, environmentName, options, otelCarrier) {
      return fetchModule(url, importer, getEnvironment(environmentName), options, otelCarrier)
    },
    async fetchWarmModules(environmentName, files) {
      const environment = project.vite.environments[environmentName]
      if (!environment) {
        throw new Error(`The environment ${environmentName} was not defined in the Vite config.`)
      }

      const warm: Record<string, FetchResult | FetchCachedFileSystemResult> = Object.create(null)

      // walk the import graphs of the requested files instead of dumping the
      // whole module graph — in large (watch) sessions the graph accumulates
      // modules this worker will never load
      const moduleGraph = environment.moduleGraph
      const queue: EnvironmentModuleNode[] = []
      for (const file of [...files, ...project.config.setupFiles]) {
        const nodes = moduleGraph.getModulesByFile(file)
        if (nodes) {
          queue.push(...nodes)
        }
      }

      const seen = new Set<EnvironmentModuleNode>()
      while (queue.length) {
        const node = queue.pop()!
        if (seen.has(node)) {
          continue
        }
        seen.add(node)
        queue.push(...node.importedModules)

        const transformResult = node.transformResult
        if (!transformResult || node.id == null) {
          continue
        }
        // the transformed code is already stored on disk either by the forks
        // pool (`cacheFs`) or by `fsModuleCache` — the worker can
        // read the file itself instead of fetching each module separately.
        // invalidated modules lose `transformResult` and drop out automatically
        const tmp = transformResult.__vitestTmp
        if (typeof tmp !== 'string') {
          continue
        }
        const entry: FetchCachedFileSystemResult = {
          cached: true,
          file: node.file,
          id: node.id,
          tmp,
          url: node.url,
          invalidate: false,
          moduleType: transformResult.__vitestModuleType,
        }
        warm[node.url] = entry
        if (node.id !== node.url) {
          warm[node.id] = entry
        }
      }

      const externals = warmExternals.get(environment)
      if (externals) {
        for (const url in externals) {
          warm[url] ??= externals[url]
        }
      }

      return warm
    },
    async fetchModuleGraph(url, importer, environmentName, options) {
      let session = linkSessions.get(options.session)
      if (!session) {
        session = createLinkSession()
        linkSessions.set(options.session, session)
      }
      acknowledgeResponses(session, options.acks)
      const environment = getEnvironment(environmentName)
      const replaced = options.testFile
        ? await getReplacedModules(environment, project.config, [
            ...project.config.setupFiles,
            options.testFile,
          ])
        : undefined
      return fetchLinkedModuleGraph(
        environment,
        url,
        importer,
        session,
        (url, importer) => fetchModule(url, importer, environment, undefined, undefined, false),
        getModuleSideEffectsResolver(project.config),
        project.config.fsModuleCache ? externalStore : undefined,
        replaced,
        options.original,
      )
    },
    async prewarmModuleGraph(environmentName, files) {
      const environment = getEnvironment(environmentName)
      const moduleGraph = environment.moduleGraph

      function getNodeMocks(node: EnvironmentModuleNode) {
        return getStaticMocks(environment, node.id!, node.transformResult)
      }

      const resolvedMocks = new Map<string, Promise<StaticMockedModules>>()
      function resolveNodeMocks(node: EnvironmentModuleNode): Promise<StaticMockedModules> {
        let mocks = resolvedMocks.get(node.id!)
        if (!mocks) {
          mocks = resolveStaticMocks(environment, project.config, node.id!, getNodeMocks(node))
          resolvedMocks.set(node.id!, mocks)
        }
        return mocks
      }

      // `import()` targets load on demand; a hoisted file's imports are all
      // rewritten to `import()`, so none of them count
      function getDynamicOnlyIds(node: EnvironmentModuleNode): Set<string> | undefined {
        const result = node.transformResult
        if (!result?.dynamicDeps?.length || getNodeMocks(node)) {
          return undefined
        }
        const staticDeps = new Set(result.deps)
        const dynamicOnly = new Set(result.dynamicDeps.filter((dep) => !staticDeps.has(dep)))
        if (!dynamicOnly.size) {
          return undefined
        }
        const ids = new Set<string>()
        for (const child of node.importedModules) {
          if (child.id != null && dynamicOnly.has(child.url)) {
            ids.add(child.id)
          }
        }
        return ids
      }

      async function load(
        url: string,
        importer: string | undefined,
      ): Promise<EnvironmentModuleNode | undefined> {
        try {
          const fetchResult = await fetchModule(
            url,
            importer,
            environment,
            undefined,
            undefined,
            false,
          )
          if ('id' in fetchResult) {
            return moduleGraph.getModuleById(fetchResult.id)
          }
        } catch {
          // the worker's own fetch will surface the error with the proper import context
        }
        return undefined
      }

      async function walkNode(node: EnvironmentModuleNode, skip: Set<string>): Promise<void> {
        const dynamicOnly = getDynamicOnlyIds(node)
        const children: Promise<void>[] = []
        for (const child of node.importedModules) {
          if (child.id == null || skip.has(child.id) || dynamicOnly?.has(child.id)) {
            continue
          }
          skip.add(child.id)
          if (child.transformResult) {
            children.push(walkNode(child, skip))
          } else {
            children.push(
              load(child.url, node.id ?? undefined).then(
                (loaded) => loaded && walkNode(loaded, skip),
              ),
            )
          }
        }
        if (children.length) {
          await Promise.all(children)
        }
      }

      async function walkRoot(root: EnvironmentModuleNode, setupMocks: Set<string>): Promise<void> {
        const { replaced, redirects } = await resolveNodeMocks(root)
        const skip = new Set([...setupMocks, ...replaced, root.id!])
        await Promise.all([
          walkNode(root, skip),
          ...redirects.map(async (redirect) => {
            const loaded = await load(redirect, root.id ?? undefined)
            if (loaded && !skip.has(loaded.id!)) {
              skip.add(loaded.id!)
              await walkNode(loaded, skip)
            }
          }),
        ])
      }

      async function loadRoots(file: string): Promise<EnvironmentModuleNode[]> {
        const nodes = moduleGraph.getModulesByFile(file)
        if (nodes?.size) {
          return Promise.all(
            Array.from(nodes, async (node) =>
              node.transformResult ? node : load(node.url, undefined),
            ),
          ).then((roots) => roots.filter((root) => root != null))
        }
        const root = await load(file, undefined)
        return root ? [root] : []
      }

      const setupRoots = await Promise.all(project.config.setupFiles.map(loadRoots))
      // mocks from setup files apply to every test file of the project
      const setupMocks = new Set<string>()
      for (const root of setupRoots.flat()) {
        ;(await resolveNodeMocks(root)).replaced.forEach((id) => setupMocks.add(id))
      }

      await Promise.all([
        ...setupRoots.flat().map((root) => walkRoot(root, new Set())),
        ...files.map(async (file) => {
          const roots = await loadRoots(file)
          await Promise.all(roots.map((root) => walkRoot(root, setupMocks)))
        }),
      ])
    },
    async resolve(id, importer, environmentName) {
      const environment = project.vite.environments[environmentName]
      if (!environment) {
        throw new Error(`The environment ${environmentName} was not defined in the Vite config.`)
      }
      const resolved = await environment.pluginContainer.resolveId(id, importer)
      if (!resolved) {
        return null
      }
      const file = cleanUrl(resolved.id)
      if (resolved.external) {
        return {
          file,
          // this is only used by the module mocker and it always
          // standardizes the id to mock "node:url" and "url" at the same time
          url: isBuiltin(resolved.id) ? toBuiltin(resolved.id) : resolved.id,
          id: resolved.id,
        }
      }
      return {
        file: cleanUrl(resolved.id),
        url: normalizeResolvedIdToUrl(environment, resolved.id),
        id: resolved.id,
      }
    },

    snapshotSaved(snapshot) {
      vitest.snapshot.add(snapshot)
    },
    resolveSnapshotPath(testPath: string) {
      return vitest.snapshot.resolvePath<ResolveSnapshotPathHandlerContext>(testPath, {
        config: project.serializedConfig,
      })
    },
    async transform(id) {
      const environment = project.vite.environments.__vitest_vm__
      if (!environment) {
        throw new Error(
          `The VM environment was not defined in the Vite config. This is a bug in Vitest. Please, open a new issue with reproduction.`,
        )
      }

      const url = normalizeResolvedIdToUrl(environment, fileURLToPath(id))
      const result = await environment.transformRequest(url).catch(handleRollupError)
      return { code: result?.code }
    },
    async onQueued(file) {
      if (methodsOptions.collect) {
        vitest.state.collectFiles(project, [file])
      } else {
        await vitest._testRun.enqueued(project, file)
      }
    },
    async onCollected(files) {
      if (methodsOptions.collect) {
        vitest.state.collectFiles(project, files)
      } else {
        await vitest._testRun.collected(project, files)
      }
    },
    onAfterSuiteRun(meta) {
      vitest.coverageProvider?.onAfterSuiteRun(meta)
    },
    async onTestBenchmark(testId, benchmark) {
      return vitest._testRun.recordBenchmark(testId, benchmark)
    },
    async readBenchmarkResult(relativePath) {
      return project.benchmark.readResult(relativePath)
    },
    async writeBenchmarkResult(relativePath, data) {
      return project.benchmark.writeResult(relativePath, data)
    },
    async onTaskArtifactRecord(testId, artifact) {
      return vitest._testRun.recordArtifact(testId, artifact)
    },
    async onTaskUpdate(packs, events) {
      if (methodsOptions.collect) {
        vitest.state.updateTasks(packs)
      } else {
        await vitest._testRun.updated(packs, events)
      }
    },
    async onUserConsoleLog(log) {
      if (methodsOptions.collect) {
        vitest.state.updateUserLog(log)
      } else {
        await vitest._testRun.log(log)
      }
    },
    onUnhandledError(err, type) {
      vitest.state.catchError(err, type)
    },
    onAsyncLeaks(leaks) {
      vitest.state.catchLeaks(leaks)
    },
    onTestModuleDependencies(filepath, dependencies) {
      vitest.cache._dependencies.record(project, filepath, dependencies)
    },
    onCancel(reason) {
      vitest.cancelCurrentRun(reason)
    },
    getCountOfFailedTests(excludedTestId) {
      return vitest.state.getCountOfFailedTests(excludedTestId)
    },

    ensureModuleGraphEntry(id, importer) {
      const filepath = id.startsWith('file:') ? fileURLToPath(id) : id
      const importerPath = importer.startsWith('file:') ? fileURLToPath(importer) : importer
      // environment itself doesn't matter
      const moduleGraph = project.vite.environments.__vitest__?.moduleGraph
      if (!moduleGraph) {
        // TODO: is it possible?
        console.error('no module graph for', id)
        return
      }
      const importerNode =
        moduleGraph.getModuleById(importerPath) || moduleGraph.createFileOnlyEntry(importerPath)
      const moduleNode =
        moduleGraph.getModuleById(filepath) || moduleGraph.createFileOnlyEntry(filepath)

      if (!moduleGraph.idToModuleMap.has(importerPath)) {
        importerNode.id = importerPath
        moduleGraph.idToModuleMap.set(importerPath, importerNode)
      }
      if (!moduleGraph.idToModuleMap.has(filepath)) {
        moduleNode.id = filepath
        moduleGraph.idToModuleMap.set(filepath, moduleNode)
      }

      // this is checked by the "printError" function - TODO: is there a better way?
      moduleNode.transformResult = {
        code: ' ',
        map: null,
      }
      importerNode.importedModules.add(moduleNode)
      moduleNode.importers.add(importerNode)
    },
  }
}
