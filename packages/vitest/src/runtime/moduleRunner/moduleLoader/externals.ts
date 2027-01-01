import type { LoaderExternal, LoaderProvider } from '../../../types/moduleLoader'
import type { LoaderEvaluator } from './evaluator'
import type { ModuleGraph, ModuleGraphClient } from './graph'
import type { ModuleInstance } from './instance'
import { createModuleNamespace } from './namespace'
import {
  AsyncExternalError,
  createTopLevelAwaitMessage,
  isAsyncExternal,
  isRequireAsyncError,
  SyncRequestError,
  withoutRestart,
} from './utils'

export interface ExternalModulesOptions {
  evaluator: LoaderEvaluator
  graph: ModuleGraph
  client: ModuleGraphClient
  // the names that the code reads from each import of a package without side effects
  usedProviders: Map<LoaderExternal, Set<string>>
  getVitestExternal?: (id: string) => LoaderExternal | null
}

/**
 * The modules that Node loads for one module loader: `require` loads them synchronously,
 * `import()` loads the ones that `require` cannot load.
 */
export class ExternalModules {
  private namespaces = new Map<string, any>()
  // `require` throws for a file that Node loads for one of these
  private imports = new Set<Promise<unknown>>()
  private providerNamespaces = new WeakMap<LoaderExternal, Record<string, unknown>>()

  constructor(private options: ExternalModulesOptions) {}

  // the namespace of a CommonJS external depends on the mode of the importer, see `nodeMode`
  private key(
    externalize: string,
    type: LoaderExternal['type'],
    importer: ModuleInstance | undefined,
  ): string {
    return type === 'commonjs' && importer?.record.nodeMode ? `${externalize}\0node` : externalize
  }

  // the namespace of an external, if it is loaded
  peek(external: LoaderExternal, importer: ModuleInstance | undefined): any {
    return this.namespaces.get(this.key(external.externalize, external.type, importer))
  }

  // the external is loaded for an importer of any mode
  has(id: string): boolean {
    return this.namespaces.has(id) || this.namespaces.has(`${id}\0node`)
  }

  // the `import()` calls that did not finish
  wait(): Promise<void> | undefined {
    if (!this.imports.size) {
      return undefined
    }
    return Promise.allSettled(this.imports).then(() => this.wait())
  }

  // another `import()` can start while this one waits, so the check runs again right before `fn`
  after<T>(fn: () => T): T | Promise<T> {
    const waiting = this.wait()
    return waiting ? waiting.then(() => this.after(fn)) : fn()
  }

  /**
   * Loads the external synchronously. A package without side effects runs only the files
   * of the names that the code reads.
   */
  load(external: LoaderExternal, importer: ModuleInstance | undefined): any {
    if (external.providers) {
      return this.getProviderNamespace(external, external.providers)
    }
    return this.require(external.externalize, external.type, importer)
  }

  private require(
    externalize: string,
    type: LoaderExternal['type'],
    importer: ModuleInstance | undefined,
  ): any {
    const key = this.key(externalize, type, importer)
    const cached = this.namespaces.get(key)
    if (cached !== undefined) {
      return cached
    }
    const vitest = this.options.getVitestExternal?.(externalize)
    let namespace: any
    try {
      namespace = this.options.evaluator.requireExternalModule(
        vitest?.externalize ?? externalize,
        !!importer?.record.nodeMode,
      )
    } catch (error) {
      // `require` checks the graph of an ES module before a module of the graph runs
      if (type === 'module' && isRequireAsyncError(error)) {
        const message = createTopLevelAwaitMessage(externalize)
        // the importers of a known external wait for `import()`, so only a new one starts requests again
        throw this.options.graph.markAsyncExternal(externalize)
          ? new AsyncExternalError(message)
          : new SyncRequestError(message)
      }
      throw error
    }
    this.namespaces.set(key, namespace)
    return namespace
  }

  // the files of the selected names run with the importer, a read runs the file of another name
  private getProviderNamespace(
    external: LoaderExternal,
    providers: Record<string, LoaderProvider>,
  ): Record<string, unknown> {
    let namespace = this.providerNamespaces.get(external)
    if (!namespace) {
      namespace = createModuleNamespace()
      for (const name of Object.keys(providers).sort()) {
        const provider = providers[name]
        Object.defineProperty(namespace, name, {
          enumerable: true,
          configurable: true,
          get: () => {
            const exports = withoutRestart(() =>
              this.require(provider.externalize, 'module', undefined),
            )
            return provider.name === '*' ? exports : exports[provider.name]
          },
        })
      }
      Object.preventExtensions(namespace)
      this.providerNamespaces.set(external, namespace)
    }
    for (const provider of this.getUsedProviders(external)) {
      this.require(provider.externalize, 'module', undefined)
    }
    return namespace
  }

  // in the order of the names in the import declaration
  private getUsedProviders(external: LoaderExternal): LoaderProvider[] {
    const names = this.options.usedProviders.get(external)
    const providers = external.providers
    if (!names || !providers) {
      return []
    }
    const used: LoaderProvider[] = []
    for (const name in providers) {
      if (names.has(name)) {
        used.push(providers[name])
      }
    }
    return used
  }

  async import(external: LoaderExternal, importer: ModuleInstance | undefined): Promise<any> {
    const key = this.key(external.externalize, external.type, importer)
    const cached = this.namespaces.get(key)
    if (cached !== undefined) {
      return cached
    }
    const vitest = this.options.getVitestExternal?.(external.externalize)
    const loading = this.options.evaluator.runExternalModule(
      vitest?.externalize ?? external.externalize,
      { commonjs: external.type === 'commonjs', nodeMode: !!importer?.record.nodeMode },
    )
    this.imports.add(loading)
    try {
      const namespace = await loading
      this.namespaces.set(key, namespace)
      return namespace
    } finally {
      this.imports.delete(loading)
    }
  }

  /**
   * `require` cannot load some externals, so an importer that can wait loads them
   * with `import()` first. `undefined` if `require` can load the external.
   */
  importAsync(
    external: LoaderExternal,
    importer: ModuleInstance | undefined,
  ): Promise<any> | undefined {
    const { graph, client } = this.options
    const files = external.providers ? this.getUsedProviders(external) : [external]
    const pending: Promise<any>[] = []
    for (const file of files) {
      const type = 'type' in file ? file.type : 'module'
      if (
        isAsyncExternal(file, (id) => graph.canRequire(id, client)) &&
        !this.namespaces.has(this.key(file.externalize, type, importer))
      ) {
        pending.push(this.import({ externalize: file.externalize, type }, importer))
      }
    }
    if (!pending.length) {
      return undefined
    }
    return Promise.all(pending).then(() => this.load(external, importer))
  }
}
