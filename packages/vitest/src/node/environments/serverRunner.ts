import type { DevEnvironment, ViteDevServer } from 'vite'
import type { ModuleLoader } from '../../runtime/moduleRunner/moduleLoader/loader'
import type { FetchCachedFileSystemResult, VitestFetchResult } from '../../types/general'
import type { ResolvedConfig } from '../types/config'
import type { ModuleTransformService } from './transformService'
import { readFile } from 'node:fs/promises'
import { isRunnableDevEnvironment } from 'vite'
import { ModuleRunner } from 'vite/module-runner'
import { VitestModuleEvaluator } from '#module-evaluator'
import { VitestEvaluatedModules } from '../../runtime/moduleRunner/evaluatedModules'
import { splitSourceMap, withInlineSourceMap } from '../../utils/moduleSourceMap'
import { isLinkedDevEnvironment } from '../plugins/runnerTransform'
import { acknowledgeResponses, createLinkSession, fetchLinkedModuleGraph } from './linkedGraph'
import { getModuleSideEffectsResolver } from './moduleSideEffects'
import { normalizeResolvedIdToUrl } from './normalizeUrl'

export class ServerModuleRunner extends ModuleRunner {
  private loader: Promise<ModuleLoader> | undefined

  constructor(
    private environment: DevEnvironment,
    private transformService: ModuleTransformService,
    private config: ResolvedConfig,
  ) {
    const evaluator = new VitestModuleEvaluator()
    super(
      {
        hmr: false,
        evaluatedModules: new VitestEvaluatedModules(),
        transport: {
          async invoke(event) {
            if (event.type !== 'custom') {
              throw new Error(`Vitest Module Runner doesn't support Vite HMR events.`)
            }
            const { name, data } = event.data
            if (name === 'getBuiltins') {
              return await environment.hot.handleInvoke(event)
            }
            if (name !== 'fetchModule') {
              return { error: new Error(`Unknown method: ${name}. Expected "fetchModule".`) }
            }
            try {
              let result: VitestFetchResult | FetchCachedFileSystemResult =
                await transformService.fetch(data[0], data[1], environment, false, data[2])
              if ('tmp' in result) {
                const { code, sourceMap } = splitSourceMap(await readFile(result.tmp, 'utf-8'))
                result = { ...result, code, sourceMap }
              }
              return {
                result: config.inspector.openInMainProcess ? withInlineSourceMap(result) : result,
              }
            } catch (error) {
              return { error }
            }
          },
        },
      },
      evaluator,
    )
  }

  async import(rawId: string): Promise<any> {
    const resolved = await this.environment.pluginContainer.resolveId(rawId, this.config.root)
    // Vite will make "@vitest/coverage-v8" into "@vitest/coverage-v8.js" url
    // instead of using an actual file path-like URL, so we resolve it here first
    const url = resolved ? normalizeResolvedIdToUrl(this.environment, resolved.id) : rawId
    if (isLinkedDevEnvironment(this.environment)) {
      const loader = await (this.loader ??= this.createLoader())
      return loader.import(url)
    }
    return super.import(url)
  }

  private async createLoader(): Promise<ModuleLoader> {
    const [{ ModuleLoader }, { ModuleRecords }, { createNodeImportMeta }, { LoaderEvaluator }] =
      await Promise.all([
        import('../../runtime/moduleRunner/moduleLoader/loader'),
        import('../../runtime/moduleRunner/moduleLoader/records'),
        import('../../runtime/moduleRunner/moduleRunner'),
        import('../../runtime/moduleRunner/moduleLoader/evaluator'),
      ])
    const environment = this.environment
    const session = createLinkSession()
    const resolveSideEffects = getModuleSideEffectsResolver(this.config)
    const externalStore = this.transformService.getExternalAnalysisStore()
    const fetch = (url: string, importer: string | undefined) =>
      this.transformService.fetch(url, importer, environment, false)
    return new ModuleLoader({
      records: new ModuleRecords(),
      evaluator: new LoaderEvaluator(),
      evaluatedModules: this.evaluatedModules,
      createImportMeta: createNodeImportMeta,
      fetchModuleGraph: (url, importer, request) => {
        acknowledgeResponses(session, request.acks)
        return fetchLinkedModuleGraph(
          environment,
          url,
          importer,
          session,
          fetch,
          resolveSideEffects,
          externalStore,
          undefined,
          request.original,
        )
      },
      inlineSourceMap: () => this.config.inspector.openInMainProcess === true,
    })
  }
}

// Override the SSR environment's runner so user `configureServer` hooks that
// call `server.environments.ssr.runner.import(...)` get Vitest's module runner.
export function installSsrModuleRunner(
  server: ViteDevServer,
  transformService: ModuleTransformService,
  config: ResolvedConfig,
): void {
  const ssrEnvironment = server.environments.ssr
  if (!isRunnableDevEnvironment(ssrEnvironment)) {
    return
  }
  const ssrRunner = new ServerModuleRunner(ssrEnvironment, transformService, config)
  Object.defineProperty(ssrEnvironment, 'runner', {
    value: ssrRunner,
    writable: true,
    configurable: true,
  })
}
