import type {
  ResolvedConfig as ResolvedViteConfig,
  ViteDevServer,
  Plugin as VitePlugin,
} from 'vite'
import type { PluginHarness } from '../config/pluginHarness'
import type { Vitest } from '../core'
import type { ParentProjectBrowser } from '../types/browser'
import type {
  ConfigResolutionCaptures,
  ResolvedConfig,
  ResolvedProjectEntry,
} from '../types/config'
import c from 'tinyrainbow'
import {
  listenBundledEnvironments,
  setupBundledEnvironmentsInput,
} from '../environments/bundledEnvironments'
import { createViteServer } from '../vite'
import { createViteLogger } from '../viteLogger'

function sortPluginsByEnforce(plugins: VitePlugin[]): VitePlugin[] {
  const pre: VitePlugin[] = []
  const normal: VitePlugin[] = []
  const post: VitePlugin[] = []
  for (const plugin of plugins) {
    if (plugin.enforce === 'pre') {
      pre.push(plugin)
    } else if (plugin.enforce === 'post') {
      post.push(plugin)
    } else {
      normal.push(plugin)
    }
  }
  return [...pre, ...normal, ...post]
}

export function BrowserLoaderPlugin(
  captures: ConfigResolutionCaptures,
  harness: PluginHarness,
): VitePlugin[] {
  return [
    {
      name: 'vitest:browser:loader',
      // `pre` so the browser plugins injected via `applyToEnvironment` land before
      // Vite's internal resolver in the `client` environment (so e.g. the
      // `vitest/browser` virtual module wins over the node stub resolution).
      enforce: 'pre',
      async config(viteConfig) {
        const browser = viteConfig.test?.browser
        if (!browser?.enabled) {
          return
        }
        // The provider can be configured at the project level or per instance
        // (e.g. connect mode). All instances in a project share one provider
        // (validated in `resolveTestConfig`), so any instance's server factory
        // builds the shared server.
        const provider =
          browser.provider ?? browser.instances?.find((instance) => instance.provider)?.provider
        if (!provider || typeof provider.serverFactory !== 'function') {
          throw new Error(
            `Browser Mode was enabled, but provider was not specified anywhere. See https://vitest.dev/guide/browser/#configuration`,
          )
        }
        const contribution = await provider.serverFactory()
        captures.browserContribution = contribution
        const browserConfig = await contribution.config(viteConfig, harness)
        const logLevel = viteConfig.logLevel ?? 'warn'
        const logger = createViteLogger(harness.logger, logLevel, {
          allowClearScreen: false,
        })
        return {
          ...browserConfig,
          customLogger: {
            ...logger,
            info(message, options) {
              // https://github.com/vitejs/vite/blob/ba3119397d0110952f29965774c627a3017d7292/packages/vite/src/node/optimizer/optimizer.ts#L76-L86
              // https://github.com/vitejs/vite/blob/ba3119397d0110952f29965774c627a3017d7292/packages/vite/src/node/optimizer/optimizer.ts#L483-L490
              const isOptimizerMessage =
                message.includes('dependency optimized: ') ||
                message.includes('dependencies optimized: ') ||
                message.includes('optimized dependencies changed. reloading')
              if (isOptimizerMessage) {
                // escalate from `info` to `warn` so it shows up on Vitest's default logLevel `warn`
                logger.warn(message, options)
              } else {
                logger.info(message, options)
              }
              if (message.includes('optimized dependencies changed. reloading')) {
                logger.warn(
                  [
                    c.yellow(
                      `\n${c.bold('[vitest]')} Vite unexpectedly reloaded a test. This may cause tests to fail, lead to flaky behaviour or duplicated test runs.\n`,
                    ),
                    c.yellow(
                      `For a stable experience, add the newly optimized dependencies to your config's ${c.bold('`optimizeDeps.include`')} field manually.\n`,
                    ),
                  ].join(''),
                )
              }
            },
          },
        }
      },
      applyToEnvironment(environment) {
        const contribution = captures.browserContribution
        if (contribution && environment.name === 'client') {
          // `post` browser plugins are injected by `vitest:browser:loader:post`
          // instead, so they run after the `post` plugins of the main pipeline
          // rather than at this `pre` position. For example, the mocker's
          // `vitest:browser:esm-injector` must run after `vitest:mocks`, which is
          // added by the main pipeline and is not part of `contribution.plugins`.
          return sortPluginsByEnforce(
            contribution.plugins.filter((plugin) => plugin.enforce !== 'post'),
          )
        }
        return false
      },
      configureServer: {
        order: 'pre',
        async handler(server) {
          await captures.browserContribution?.configureServer(server)
        },
      },
      transformIndexHtml: {
        order: 'pre',
        async handler(html, ctx) {
          return captures.browserContribution?.transformIndexHtml(ctx)
        },
      },
    },
    {
      name: 'vitest:browser:loader:post',
      enforce: 'post',
      applyToEnvironment(environment) {
        const contribution = captures.browserContribution
        if (contribution && environment.name === 'client') {
          return sortPluginsByEnforce(
            contribution.plugins.filter((plugin) => plugin.enforce === 'post'),
          )
        }
        return false
      },
    },
  ]
}

const deferredListen = new WeakMap<
  ViteDevServer,
  { port: number | undefined; listening?: Promise<void> }
>()

export function listenClusterServer(server: ViteDevServer): Promise<void> {
  const deferred = deferredListen.get(server)
  if (!deferred) {
    return Promise.resolve()
  }
  deferred.listening ??= server.listen(deferred.port).then(
    () => {
      deferredListen.delete(server)
    },
    (error) => {
      deferred.listening = undefined
      throw error
    },
  )
  return deferred.listening
}

export async function createClusterServer(
  vitest: Vitest,
  viteConfig: ResolvedViteConfig,
  config: ResolvedConfig,
  children: readonly ResolvedProjectEntry[],
): Promise<{ server: ViteDevServer; parent?: ParentProjectBrowser }> {
  const contribution = config._browserContribution

  const projectConfigs = children.length ? children.map((child) => child.projectConfig) : [config]
  await setupBundledEnvironmentsInput(
    viteConfig,
    projectConfigs,
    // the watch mode can run any test file later
    config.watch ? [] : (vitest.config._cliFilters ?? []),
    viteConfig.environments.client.isBundled
      ? await contribution?.getBundledEntries(projectConfigs, viteConfig.root)
      : undefined,
  )

  if (!contribution) {
    const server = await createViteServer(viteConfig)
    if (config.api.port != null) {
      await server.listen(config.api.port)
    } else {
      await listenBundledEnvironments(server)
    }
    return { server }
  }

  const parent = contribution.createParent({ config, vitest })
  contribution.parent = parent

  // Start browser launches now so their latency overlaps Vite server creation.
  // Entries that cannot run browser tests are skipped because they will never
  // initialize a provider that could adopt and close the prepared browser.
  const harness = vitest._harness
  for (const child of children) {
    if (
      child.hidden ||
      child.hasTestFiles === false ||
      (child.projectConfig.typecheck.enabled && child.projectConfig.typecheck.only)
    ) {
      continue
    }
    // The Vite server is shared, but each child carries its own resolved
    // provider and browser options, so it must be prewarmed independently.
    const projectConfig = child.projectConfig
    const prewarm = projectConfig.browser.provider?.prewarm
    // the pool runs at most `maxWorkers` browser instances at a time,
    // the rest would only sit idle until their project gets a turn
    if (!prewarm || harness._prewarmedBrowsers >= projectConfig.maxWorkers) {
      continue
    }
    harness._prewarmedBrowsers++
    prewarm({ config: projectConfig, vitest })
  }

  const server = await createViteServer(viteConfig)
  // listen on startup only for `api`/`ui`, otherwise on the first browser launch
  // (collect-only processes never listen, so Vite never starts a dependency scan)
  if (config._apiRequested) {
    await server.listen(config.api.port)
  } else {
    deferredListen.set(server, { port: config.api.port })
    // Vite runs plugin buildStart hooks on listen; global setup and --changed
    // transform modules before the first browser launch
    // the bundle runs its own buildStart hooks
    if (!server.environments.client.bundledDev) {
      await server.environments.client.pluginContainer.buildStart()
    }
  }
  contribution.setupRpc(parent)
  return { server, parent }
}
