import type { DevEnvironment } from 'vite'
import type { LazyImportsOptions, ResolvedLazyImportsOptions } from '../types/config'

// also the environment that `applyToEnvironment` of a plugin gets
type Environment = Pick<DevEnvironment, 'name' | 'getTopLevelConfig'>

const resolvedOptions = new WeakMap<object, ResolvedLazyImportsOptions>()

export function resolveLazyImports(
  lazyImports: boolean | LazyImportsOptions | undefined,
): ResolvedLazyImportsOptions | false {
  if (!lazyImports) {
    return false
  }
  const options = lazyImports === true ? {} : lazyImports
  return {
    moduleSideEffects: options.moduleSideEffects,
    propertyReadSideEffects: options.propertyReadSideEffects === false ? false : 'always',
    unknownGlobalSideEffects: options.unknownGlobalSideEffects !== false,
  }
}

// the `config` hook decides it before the environments exist
export function isModuleLoaderEnvironment(
  name: string,
  lazyImports: boolean,
  browserEnabled: boolean,
): boolean {
  return lazyImports && name !== '__vitest_vm__' && !(name === 'client' && browserEnabled)
}

/**
 * The options of `experimental.lazyImports` if the module loader runs the code of the environment.
 * Vitest transforms the modules of these environments itself, so the module loader gets the
 * analysis from the same parse. The config of the server of the environment decides it:
 * a project server can use the transform service of the root.
 */
export function getModuleLoaderOptions(
  environment: Environment,
): ResolvedLazyImportsOptions | false {
  const config = environment.getTopLevelConfig()
  const test = config.test
  const lazyImports = test?.experimental?.lazyImports
  if (!isModuleLoaderEnvironment(environment.name, !!lazyImports, !!test?.browser?.enabled)) {
    return false
  }
  let options = resolvedOptions.get(config)
  if (!options) {
    options = resolveLazyImports(lazyImports) || undefined
    if (options) {
      resolvedOptions.set(config, options)
    }
  }
  return options ?? false
}

export function usesModuleLoader(environment: Environment): boolean {
  return getModuleLoaderOptions(environment) !== false
}
