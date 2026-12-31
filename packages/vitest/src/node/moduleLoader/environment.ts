import type { DevEnvironment } from 'vite'
import type {
  ResolvedConfig,
  LazyImportsOptions,
  ResolvedLazyImportsOptions,
  ResolvedSyncModuleRunnerOptions,
  SyncModuleRunnerOptions,
} from '../types/config'

// also the environment that `applyToEnvironment` of a plugin gets
type Environment = Pick<DevEnvironment, 'name' | 'getTopLevelConfig'>

const resolvedOptions = new WeakMap<object, ResolvedSyncModuleRunnerOptions>()

export function isSyncModuleRunnerEnabled(
  option: boolean | SyncModuleRunnerOptions | undefined,
): boolean {
  return typeof option === 'object' ? option.enabled !== false : !!option
}

export function resolveSyncModuleRunner(
  option: boolean | SyncModuleRunnerOptions | undefined,
): ResolvedSyncModuleRunnerOptions | false {
  if (!isSyncModuleRunnerEnabled(option)) {
    return false
  }
  return {
    enabled: true,
    strict: typeof option === 'object' && option.strict === true,
    lazyImports: resolveLazyImports(typeof option === 'object' ? option.lazyImports : false),
  }
}

function resolveLazyImports(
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
  syncModuleRunner: boolean,
  browserEnabled: boolean,
): boolean {
  return syncModuleRunner && name !== '__vitest_vm__' && !(name === 'client' && browserEnabled)
}

/**
 * The options of `experimental.syncModuleRunner` if the module loader runs the code of the environment.
 * Vitest transforms the modules of these environments itself, so the module loader gets the
 * analysis from the same parse. The config of the server of the environment decides it:
 * a project server can use the transform service of the root.
 */
export function getModuleLoaderOptions(
  environment: Environment,
): ResolvedSyncModuleRunnerOptions | false {
  const config = environment.getTopLevelConfig()
  const test = config.test
  const option = test?.experimental?.syncModuleRunner
  if (
    !isModuleLoaderEnvironment(
      environment.name,
      isSyncModuleRunnerEnabled(option),
      !!test?.browser?.enabled,
    )
  ) {
    return false
  }
  let options = resolvedOptions.get(config)
  if (!options) {
    options = resolveSyncModuleRunner(option) || undefined
    if (options) {
      resolvedOptions.set(config, options)
    }
  }
  return options ?? false
}

export function usesModuleLoader(environment: Environment): boolean {
  return getModuleLoaderOptions(environment) !== false
}

export function usesLazyImports(config: ResolvedConfig): boolean {
  const runner = config.experimental.syncModuleRunner
  return runner && !!runner.lazyImports
}
