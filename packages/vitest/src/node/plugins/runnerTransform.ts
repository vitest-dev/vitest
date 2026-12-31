import type { UserConfig, Plugin as VitePlugin } from 'vite'
import { builtinModules } from 'node:module'
import {
  isModuleLoaderEnvironment,
  isSyncModuleRunnerEnabled,
  resolveSyncModuleRunner,
} from '../moduleLoader/environment'
import { resolveOptimizerConfig } from './utils'

export function ModuleRunnerTransform(): VitePlugin {
  let testConfig: NonNullable<UserConfig['test']>

  // make sure Vite always applies the module runner transform
  return {
    name: 'vitest:environments-module-runner',
    config: {
      order: 'post',
      handler(config) {
        testConfig = config.test || {}

        // In browser mode the `client` environment serves test code to a real
        // browser via native ESM, so it must NOT be module-runner-transformed.
        // `ssr`/`__vitest__` keep the transform (node-side global setup + watch
        // run there). Note: jsdom/happy-dom (node mode) also uses `client` and
        // DOES need the transform, hence the `browser.enabled` gate.
        const browserEnabled = !!config.test?.browser?.enabled

        config.environments ??= {}

        // Vite 8.5 replaces `import defer` with `import`, because browsers do not support it.
        // The flag also removes the interop of optimized dependencies
        const usesOptimizer = Object.values(testConfig.deps?.optimizer ?? {}).some(
          (optimizer) => optimizer?.enabled,
        )
        const syncModuleRunner = isSyncModuleRunnerEnabled(
          testConfig.experimental?.syncModuleRunner,
        )
        if (syncModuleRunner && !browserEnabled && !usesOptimizer) {
          config.experimental = Object.assign({ preserveImportDefer: true }, config.experimental)
        }
        const runner = resolveSyncModuleRunner(testConfig.experimental?.syncModuleRunner)
        if (runner && runner.strict && !browserEnabled) {
          // Vite 8.5 has the option
          config.experimental = Object.assign({ importAttributes: true }, config.experimental)
          config.json = { namedExports: false, ...config.json }
        }

        const names = new Set(Object.keys(config.environments))
        names.add('client')
        names.add('ssr')

        const pool = config.test?.pool
        if (pool === 'vmForks' || pool === 'vmThreads') {
          names.add('__vitest_vm__')
        }

        for (const name of names) {
          config.environments[name] ??= {}

          const environment = config.environments[name]
          // other environments consumed by the browser are not run by Vitest
          if (browserEnabled && name !== 'client' && environment.consumer === 'client') {
            continue
          }
          environment.dev ??= {}
          // vm tests run using the native import mechanism
          if (name === '__vitest_vm__') {
            environment.dev.moduleRunnerTransform = false
            environment.consumer = 'client'
          } else if (name === 'client' && browserEnabled) {
            environment.dev.moduleRunnerTransform = false
          } else {
            // Vitest transforms the modules for the module loader itself
            environment.dev.moduleRunnerTransform = !isModuleLoaderEnvironment(
              name,
              syncModuleRunner,
              browserEnabled,
            )
          }
          if (name !== 'client' || !browserEnabled) {
            environment.dev.preTransformRequests = false
          }
          // the browser bundle has no optimizer that replaces `process.env.NODE_ENV` in dependencies
          const isBrowserBundle =
            name === 'client' &&
            browserEnabled &&
            (environment.isBundled ?? config.experimental?.bundledDev)
          if (!isBrowserBundle) {
            environment.keepProcessEnv = true
          }
        }
      },
    },
    configEnvironment: {
      order: 'post',
      handler(name, config) {
        // In browser mode the `client` environment (and any other environment
        // consumed by the browser) is browser-managed: don't apply node-runner
        // externalization / `optimizeDeps` to it (that would discard the browser
        // `optimizeDeps.include`, e.g. `vitest > expect-type`).
        if (testConfig.browser?.enabled && (name === 'client' || config.consumer === 'client')) {
          return
        }

        if (name !== '__vitest__') {
          const optimizerOptions =
            name === '__vitest_vm__' ? undefined : testConfig?.deps?.optimizer?.[name]
          config.optimizeDeps = resolveOptimizerConfig(optimizerOptions, config.optimizeDeps)
        }

        if (name === '__vitest_vm__') {
          return
        }

        config.resolve ??= {}

        // remove Vite's externalization logic because we have our own (unfortunately)
        config.resolve.external = [
          ...builtinModules,
          ...builtinModules.filter((m) => !m.startsWith('node:')).map((m) => `node:${m}`),
        ]

        // by setting `noExternal` to `true`, we make sure that
        // Vite will never use its own externalization mechanism
        // to externalize modules and always resolve static imports
        // in both SSR and Client environments
        config.resolve.noExternal = true
      },
    },
  }
}
