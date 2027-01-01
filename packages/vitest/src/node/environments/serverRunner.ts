import type { DevEnvironment, ViteDevServer } from 'vite'
import type { TestModuleRunner } from '../../runtime/moduleRunner/testModuleRunner'
import type { FetchCachedFileSystemResult, VitestFetchResult } from '../../types/general'
import type { ResolvedConfig } from '../types/config'
import type { ModuleTransformService } from './transformService'
import { readFile } from 'node:fs/promises'
import { isRunnableDevEnvironment } from 'vite'
import { ModuleRunner } from 'vite/module-runner'
import { VitestModuleEvaluator } from '#module-evaluator'
import { VitestEvaluatedModules } from '../../runtime/moduleRunner/evaluatedModules'
import { splitSourceMap, withInlineSourceMap } from '../../utils/moduleSourceMap'
import { usesLazyImports, usesModuleLoader } from '../moduleLoader/environment'
import { ModuleGraphSession } from '../moduleLoader/session'
import { getModuleSideEffectsResolver } from '../moduleLoader/sideEffects'
import { normalizeResolvedIdToUrl } from './normalizeUrl'

class ServerModuleRunner extends ModuleRunner {
  constructor(
    private environment: DevEnvironment,
    transformService: ModuleTransformService,
    private config: ResolvedConfig,
  ) {
    super(
      {
        hmr: false,
        rolldownRuntime: environment.config.isBundled,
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
            if (name === 'resetBundledDevClient') {
              return { result: undefined }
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
      new VitestModuleEvaluator(),
    )
  }

  async import(rawId: string): Promise<any> {
    const resolved = await this.environment.pluginContainer.resolveId(rawId, this.config.root)
    if (!resolved) {
      return super.import(rawId)
    }
    // Vite will make "@vitest/coverage-v8" into "@vitest/coverage-v8.js" url
    // instead of using an actual file path-like URL, so we resolve it here first
    const url = normalizeResolvedIdToUrl(this.environment, resolved.id)
    return super.import(url)
  }
}

/**
 * The runner of the main process for an environment. With `experimental.syncModuleRunner`,
 * the module loader runs the modules, and the server answers its graph requests directly.
 */
export async function createServerModuleRunner(
  environment: DevEnvironment,
  transformService: ModuleTransformService,
  config: ResolvedConfig,
): Promise<ModuleRunner & TestModuleRunner> {
  if (!usesModuleLoader(environment)) {
    return new ServerModuleRunner(environment, transformService, config)
  }
  const { createStandaloneRunner } = await import('../../runtime/moduleRunner/moduleLoader/runner')
  const session = new ModuleGraphSession(environment, {
    fetch: (url, importer) => transformService.fetch(url, importer, environment, false),
    lazyImports: usesLazyImports(config)
      ? { hasSideEffects: getModuleSideEffectsResolver(config) }
      : undefined,
  })
  return createStandaloneRunner({
    fetchModuleGraph: (url, importer, request) => session.fetch(url, importer, request),
    async resolveUrl(rawId) {
      const resolved = await environment.pluginContainer.resolveId(rawId, config.root)
      return resolved ? normalizeResolvedIdToUrl(environment, resolved.id) : rawId
    },
    inlineSourceMap: config.inspector.openInMainProcess === true,
  })
}

// Override the SSR environment's runner so user `configureServer` hooks that
// call `server.environments.ssr.runner.import(...)` get Vitest's module runner.
export async function installSsrModuleRunner(
  server: ViteDevServer,
  transformService: ModuleTransformService,
  config: ResolvedConfig,
): Promise<void> {
  const ssrEnvironment = server.environments.ssr
  if (!isRunnableDevEnvironment(ssrEnvironment)) {
    return
  }
  const ssrRunner = await createServerModuleRunner(ssrEnvironment, transformService, config)
  Object.defineProperty(ssrEnvironment, 'runner', {
    value: ssrRunner,
    writable: true,
    configurable: true,
  })
}
