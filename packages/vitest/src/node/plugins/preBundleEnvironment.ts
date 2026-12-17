import type { EnvironmentOptions, Plugin, ViteDevServer } from 'vite'
import type { SerializedConfig } from '../../runtime/config'
import type { TestProject } from '../project'
import { realpathSync } from 'node:fs'
import module, { builtinModules } from 'node:module'
import { cleanUrl } from '@vitest/utils/helpers'
import { getPackageInfoSync, isPackageExists } from 'local-pkg'
import { join, normalize, resolve } from 'pathe'
import * as vite from 'vite'
import {
  createInnerHappyDomImportError,
  isHappyDomFile,
} from '../../integrations/env/happy-dom-bundle'
import { isWindows } from '../../utils/env'

type PreBundledHappyDom = NonNullable<SerializedConfig['experimental']['preBundledHappyDom']>

export const preBundleEnvironmentName = '__vitest_happy_dom__'

const preBundledHappyDom = new WeakMap<ViteDevServer, PreBundledHappyDom>()

export function getPreBundledHappyDom(server: ViteDevServer): PreBundledHappyDom | undefined {
  const cached = preBundledHappyDom.get(server)
  if (cached) {
    return cached
  }
  const dep =
    server.environments[preBundleEnvironmentName]?.depsOptimizer?.metadata.optimized['happy-dom']
  // the bundle of a CommonJS entry has no named exports
  if (!dep?.src || dep.needsInterop) {
    return
  }
  // Use the same resolver as isPackageExists, including Yarn PnP.
  const pkg = getPackageInfoSync('happy-dom', { paths: [join(server.config.root, '/')] })
  if (!pkg) {
    return
  }
  const packageDir = realpath(pkg.rootPath)
  const entry = realpath(dep.src)
  if (!isHappyDomFile(entry, `${packageDir}/`)) {
    return
  }
  const result: PreBundledHappyDom = {
    // Node.js loads a file once for its real path
    file: realpath(dep.file),
    entry,
    packageDir,
  }
  preBundledHappyDom.set(server, result)
  return result
}

function realpath(file: string): string {
  try {
    return normalize(realpathSync.native(file))
  } catch {
    return file
  }
}

export function configurePreBundledEnvironment(project: TestProject): void {
  const file = getPreBundledHappyDom(project.vite)?.file
  if (file) {
    // Use Node's module cache even when server.deps.inline is true.
    project._resolver.externalizeCache.set(file, file)
    if (isWindows && file[1] === ':') {
      // The module runner uses the drive letter casing of the working directory.
      const drive =
        file[0] === file[0].toUpperCase() ? file[0].toLowerCase() : file[0].toUpperCase()
      project._resolver.externalizeCache.set(drive + file.slice(1), file)
    }
    // Cached test files keep the resolved happy-dom import.
    project.vitest.cache._modules.defineCacheKeyGenerator(
      project.config,
      () => `happy-dom-bundle:${file}`,
    )
  }
}

let warnedMissingRegisterHooks = false

export function PreBundleEnvironmentPlugin(): Plugin {
  let server: ViteDevServer | undefined
  let missingRegisterHooks = false
  return {
    name: 'vitest:pre-bundle-environment',
    enforce: 'pre',
    config: {
      order: 'post',
      handler(config) {
        const test = config.test
        if (!test?.experimental?.preBundleEnvironment || test.browser?.enabled) {
          return
        }
        const root = resolve(test.root || config.root || process.cwd())
        if (!isPackageExists('happy-dom', { paths: [join(root, '/')] })) {
          return
        }
        // the workers redirect `happy-dom` imports of dependencies with this API
        if (typeof module.registerHooks !== 'function') {
          missingRegisterHooks = true
          return
        }
        config.environments ??= {}
        config.environments[preBundleEnvironmentName] = {
          consumer: 'server',
          dev: {
            // Vite 6 and 7 identify optimized dependencies by a shared cache path prefix.
            createEnvironment(name, config) {
              return vite.createRunnableDevEnvironment(name, {
                ...config,
                cacheDir: resolve(config.cacheDir, 'happy-dom'),
              })
            },
          },
          optimizeDeps: {
            noDiscovery: true,
            include: ['happy-dom'],
            ...getOptimizerOptions(),
          },
        }
      },
    },
    configResolved(config) {
      if (missingRegisterHooks && !warnedMissingRegisterHooks) {
        warnedMissingRegisterHooks = true
        config.logger.warn(
          `\`experimental.preBundleEnvironment\` needs "module.registerHooks", which Node.js 22.15 and later support. Vitest loads happy-dom without the bundle in Node.js ${process.version}.`,
        )
      }
    },
    configureServer(viteServer) {
      server = viteServer
    },
    async resolveId(id, importer, options) {
      if (id !== 'happy-dom' && !id.startsWith('happy-dom/')) {
        return
      }
      if (!server || this.environment.name === preBundleEnvironmentName) {
        return
      }
      const preBundled = getPreBundledHappyDom(server)
      if (!preBundled) {
        return
      }
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true })
      if (!resolved) {
        return
      }
      const file = realpath(cleanUrl(resolved.id))
      const dir = `${preBundled.packageDir}/`
      if (!isHappyDomFile(file, dir) || file === `${dir}package.json`) {
        return resolved
      }
      if (id === 'happy-dom') {
        return preBundled.file
      }
      this.error(createInnerHappyDomImportError(id).message)
    },
  }
}

// Node.js loads the built-in module for `url` even if a `url` package is installed
const builtinModuleRE = new RegExp(`^(?:node:.*|${builtinModules.join('|')})$`)

function getOptimizerOptions(): EnvironmentOptions['optimizeDeps'] {
  if ('rolldownVersion' in vite) {
    return {
      rolldownOptions: {
        // `ssr.target: 'webworker'` would select the browser platform
        platform: 'node',
        external: [builtinModuleRE],
        output: {
          // happy-dom reads `constructor.name`, and the bundler renames classes with the same name
          keepNames: true,
          // V8 reads top-level `var` bindings slower than `const` ones in happy-dom's hot paths
          topLevelVar: false,
        },
      },
    }
  }
  return {
    esbuildOptions: {
      platform: 'node',
      keepNames: true,
      plugins: [
        {
          name: 'vitest:external-builtin-modules',
          setup(build) {
            build.onResolve({ filter: builtinModuleRE }, ({ path }) => ({ path, external: true }))
          },
        },
      ],
    },
  }
}
