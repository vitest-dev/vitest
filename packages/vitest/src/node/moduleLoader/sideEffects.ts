import type { Plugin } from 'vite'
import type { ResolvedConfig } from '../types/config'
import type { ModuleLoaderTransformOptions } from './transform'
import { readFileSync } from 'node:fs'
import { cleanUrl } from '@vitest/utils/helpers'
import { dirname, join, relative } from 'pathe'
import picomatch from 'picomatch'

type ModuleSideEffects = boolean | 'no-treeshake'

// Vite keeps only `id` and `meta` of the module information in dev,
// so the `moduleSideEffects` of resolved ids are recorded here
const resolvedSideEffects = new WeakMap<object, Map<string, ModuleSideEffects>>()

export function ModuleSideEffectsPlugin(): Plugin {
  let enabled = false
  return {
    name: 'vitest:module-side-effects',
    enforce: 'pre',
    configResolved(config) {
      enabled = !!config.test?.experimental?.lazyImports
    },
    resolveId: {
      order: 'pre',
      async handler(source, importer, options) {
        if (!enabled) {
          return
        }
        const resolved = await this.resolve(source, importer, {
          kind: options.kind,
          custom: options.custom,
          isEntry: options.isEntry,
          skipSelf: true,
        })
        if (resolved?.moduleSideEffects != null) {
          let modules = resolvedSideEffects.get(this.environment)
          if (!modules) {
            modules = new Map()
            resolvedSideEffects.set(this.environment, modules)
          }
          modules.set(resolved.id, resolved.moduleSideEffects)
        }
        return resolved
      },
    },
  }
}

export type ModuleSideEffectsResolver = (
  environment: object,
  id: string,
  file: string | null,
  analyzed: boolean,
) => boolean

const resolvers = new WeakMap<ResolvedConfig, ModuleSideEffectsResolver>()

/**
 * The first defined value wins: `resolveId` hooks, the nearest `package.json`,
 * then the config. `false` skips the analysis, `true` keeps it (like Rollup).
 */
export function getModuleSideEffectsResolver(config: ResolvedConfig): ModuleSideEffectsResolver {
  let resolver = resolvers.get(config)
  if (!resolver) {
    const fromConfig = createConfigSideEffects(config)
    resolver = (environment, id, file, analyzed) => {
      const value =
        resolvedSideEffects.get(environment)?.get(id) ??
        (file ? getPackageSideEffects(file) : undefined) ??
        fromConfig(id)
      if (value === false) {
        return false
      }
      if (value === 'no-treeshake') {
        return true
      }
      return analyzed
    }
    resolvers.set(config, resolver)
  }
  return resolver
}

function createConfigSideEffects(
  config: ResolvedConfig,
): (id: string) => ModuleSideEffects | undefined {
  const lazyImports = config.experimental.lazyImports
  const option = typeof lazyImports === 'object' ? lazyImports.moduleSideEffects : undefined
  if (option == null) {
    return () => undefined
  }
  if (typeof option === 'boolean') {
    return () => option
  }
  if (typeof option === 'function') {
    return (id) => option(id) ?? undefined
  }
  // only the listed modules have side effects
  const isMatch = picomatch(option, { dot: true })
  return (id) => isMatch(relative(config.root, cleanUrl(id)))
}

interface PackageSideEffects {
  type: 'module' | 'commonjs'
  noSideEffects: boolean
  test: (file: string) => ModuleSideEffects | undefined
}

const packages = new Map<string, PackageSideEffects | null>()

export function declaresNoSideEffects(file: string): boolean {
  return !!findPackage(dirname(file))?.noSideEffects
}

export function isEsmFile(file: string): boolean {
  if (file.endsWith('.mjs')) {
    return true
  }
  return /\.[jt]s$/.test(file) && findPackage(dirname(file))?.type === 'module'
}

function getPackageSideEffects(file: string): ModuleSideEffects | undefined {
  if (file[0] === '\0' || file.startsWith('virtual:')) {
    return undefined
  }
  return findPackage(dirname(file))?.test(file)
}

function findPackage(directory: string): PackageSideEffects | null {
  const cached = packages.get(directory)
  if (cached !== undefined) {
    return cached
  }
  let result: PackageSideEffects | null
  let content: string | undefined
  try {
    content = readFileSync(join(directory, 'package.json'), 'utf-8')
  } catch {}
  if (content != null) {
    result = createPackageSideEffects(directory, content)
  } else {
    const parent = dirname(directory)
    result = parent === directory ? null : findPackage(parent)
  }
  packages.set(directory, result)
  return result
}

function createPackageSideEffects(directory: string, content: string): PackageSideEffects {
  let json: { sideEffects?: unknown; type?: unknown } = {}
  try {
    json = JSON.parse(content)
  } catch {}
  const type = json.type === 'module' ? 'module' : 'commonjs'
  const sideEffects = json.sideEffects
  const noSideEffects = sideEffects === false
  if (typeof sideEffects === 'boolean') {
    return { type, noSideEffects, test: () => sideEffects }
  }
  if (Array.isArray(sideEffects)) {
    // like bundlers, a pattern without a slash matches a file name in any directory
    const patterns = sideEffects
      .filter((pattern) => typeof pattern === 'string')
      .map((pattern) => (pattern.includes('/') ? pattern.replace(/^\.\//, '') : `**/${pattern}`))
    const isMatch = picomatch(patterns, { dot: true })
    return { type, noSideEffects, test: (file) => isMatch(relative(directory, file)) }
  }
  return { type, noSideEffects, test: () => undefined }
}

// like the `treeshake` options of rolldown with the same names
export function getModuleLoaderTransformOptions(
  config: ResolvedConfig,
): Required<
  Pick<ModuleLoaderTransformOptions, 'propertyReadSideEffects' | 'unknownGlobalSideEffects'>
> {
  const lazyImports = config.experimental.lazyImports
  const options = typeof lazyImports === 'object' ? lazyImports : undefined
  return {
    propertyReadSideEffects: options?.propertyReadSideEffects !== false,
    unknownGlobalSideEffects: options?.unknownGlobalSideEffects !== false,
  }
}
