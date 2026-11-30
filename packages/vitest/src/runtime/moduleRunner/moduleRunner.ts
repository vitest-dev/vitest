import type vm from 'node:vm'
import type { EvaluatedModuleNode, EvaluatedModules, SSRImportMetadata } from 'vite/module-runner'
import type { WorkerGlobalState } from '../../types/worker'
import type { ExternalModulesExecutor } from '../external-executor'
import type { ModuleExecutionInfo } from './moduleDebug'
import type { VitestModuleEvaluator } from './moduleEvaluator'
import type { LoaderEvaluator } from './moduleLoader/evaluator'
import type { VitestMockerOptions } from './moduleMocker'
import type { VitestTransportOptions } from './moduleTransport'
import type { TestModuleRunner } from './testModuleRunner'
import { pathToFileURL } from 'node:url'
import { dirname } from 'pathe'
import * as viteModuleRunner from 'vite/module-runner'
import { Traces } from '../../utils/traces'
import { createImportMetaEnvProxy } from './moduleEvaluator'
import { VitestMocker } from './moduleMocker'
import { VitestTransport } from './moduleTransport'
import { injectQuery } from './utils'

const isWindows = process.platform === 'win32'
const metaEnv = createImportMetaEnvProxy()

export type CreateImportMeta = (
  modulePath: string,
) => viteModuleRunner.ModuleRunnerImportMeta | Promise<viteModuleRunner.ModuleRunnerImportMeta>
export const createNodeImportMeta: CreateImportMeta = (modulePath: string) => {
  // unlike the global `URL`, `pathToFileURL` keeps working when a test stubs `URL`
  const href = pathToFileURL(modulePath).href
  const directory = dirname(modulePath)
  const importMetaResolver = createImportMetaResolver()

  const meta = {
    url: href,
    filename: isWindows ? toWindowsPath(modulePath) : modulePath,
    dirname: isWindows ? toWindowsPath(directory) : directory,
    env: metaEnv,
    main: false,
    resolve(id: string, parent?: string) {
      return importMetaResolver(id, parent ?? href)
    },
    glob() {
      throw new Error(
        '[vitest] "import.meta.glob" is statically replaced during file transformation. Make sure to reference it by the full name.',
      )
    },
  }
  // like in Node, `Object.keys(import.meta)` lists only the keys of Node
  Object.defineProperty(meta, 'env', { enumerable: false })
  Object.defineProperty(meta, 'glob', { enumerable: false })
  return meta
}

function toWindowsPath(path: string) {
  return path.replace(/\//g, '\\')
}

function createImportMetaResolver() {
  if (!import.meta.resolve) {
    return () => {
      throw new Error('[vitest] "import.meta.resolve" is not supported.')
    }
  }

  return (specifier: string, importer: string) => import.meta.resolve(specifier, importer)
}

// @ts-expect-error overriding private method
export class VitestModuleRunner extends viteModuleRunner.ModuleRunner implements TestModuleRunner {
  public mocker: VitestMocker
  public moduleExecutionInfo: ModuleExecutionInfo
  private _otel: Traces
  private _callstacks: WeakMap<EvaluatedModuleNode, string[]>

  constructor(protected vitestOptions: VitestModuleRunnerOptions) {
    const options = vitestOptions
    const evaluatedModules = options.evaluatedModules
    const callstacks = new WeakMap<EvaluatedModuleNode, string[]>()
    const transport = new VitestTransport(options.transport, evaluatedModules, callstacks)
    super(
      {
        transport,
        hmr: false,
        evaluatedModules,
        sourcemapInterceptor: 'prepareStackTrace',
        createImportMeta: vitestOptions.createImportMeta,
      },
      options.evaluator,
    )
    this._callstacks = callstacks
    this._otel = vitestOptions.traces || new Traces({ enabled: false })
    this.moduleExecutionInfo = options.getWorkerState().moduleExecutionInfo
    this.mocker =
      options.mocker ||
      this.createMocker({
        spyModule: options.spyModule,
        context: options.vm?.context,
        traces: this._otel,
        resolveId: options.transport.resolveId,
        get root() {
          return options.getWorkerState().config.root
        },
        get moduleDirectories() {
          return options.getWorkerState().config.deps.moduleDirectories || []
        },
        getCurrentTestFilepath() {
          return options.getWorkerState().filepath
        },
      })

    if (options.vm) {
      options.vm.context.__vitest_mocker__ = this.mocker
    } else {
      Object.defineProperty(globalThis, '__vitest_mocker__', {
        configurable: true,
        writable: true,
        value: this.mocker,
      })
    }
  }

  protected createMocker(options: VitestMockerOptions): VitestMocker {
    return new VitestMocker(this, options)
  }

  /**
   * Vite checks that the module has exports emulating the Node.js behaviour,
   * but Vitest is more relaxed.
   *
   * We should keep the Vite behavior when there is a `strict` flag.
   * @internal
   */
  processImport(exports: Record<string, any>): Record<string, any> {
    return exports
  }

  public async import(rawId: string, options?: { invalidate?: boolean }): Promise<any> {
    const resolved = await this._otel.$(
      'vitest.module.resolve_id',
      {
        attributes: {
          'vitest.module.raw_id': rawId,
        },
      },
      async (span) => {
        const result = await this.vitestOptions.transport.resolveId(rawId)
        if (result) {
          span.setAttributes({
            'vitest.module.url': result.url,
            'vitest.module.file': result.file,
            'vitest.module.id': result.id,
          })
        }
        return result
      },
    )
    const url = resolved ? resolved.url : rawId
    if (options?.invalidate) {
      const module = this.evaluatedModules.getModuleByUrl(url)
      if (module?.evaluated) {
        this.evaluatedModules.invalidateModule(module)
      }
    }
    return super.import(url)
  }

  public async fetchModule(url: string, importer?: string): Promise<EvaluatedModuleNode> {
    const module = await (this as any).cachedModule(url, importer)
    return module
  }

  private _cachedRequest(
    url: string,
    module: EvaluatedModuleNode,
    callstack: string[] = [],
    metadata?: SSRImportMetadata,
  ) {
    this.vitestOptions.getWorkerState().dependencies?.add(module.id)
    return this.mocker.awaitEvaluation(module, () =>
      // @ts-expect-error "cachedRequest" is private
      super.cachedRequest(url, module, callstack, metadata),
    )
  }

  /**
   * @internal
   */
  public async cachedRequest(
    url: string,
    mod: EvaluatedModuleNode,
    callstack: string[] = [],
    metadata?: SSRImportMetadata,
    ignoreMock = false,
  ): Promise<any> {
    // Track for a better error message if dynamic import is not resolved properly
    this._callstacks.set(mod, callstack)

    // the factory imports a module that waits for this factory, treat it as a cycle
    if (mod.exports && this.mocker.isWaitingForFactory(mod)) {
      return mod.exports
    }

    if (ignoreMock) {
      return this._cachedRequest(url, mod, callstack, metadata)
    }

    let mocked: any
    if (mod.meta && 'mockedModule' in mod.meta) {
      const mockId = this.mocker.getMockPath(mod.id)
      const currentMock = this.mocker.getDependencyMock(mod.id)
      // bypass mock and force "importActual" behavior when:
      // - mock was removed by doUnmock (stale mockedModule in meta)
      if (!currentMock) {
        const node = await this.fetchModule(injectQuery(url, '_vitest_original'))
        return this._cachedRequest(node.url, node, callstack, metadata)
      }
      // - self-import: mock factory/file is importing the module it's mocking
      const isSelfImport =
        callstack.includes(mockId) ||
        this.mocker.isResolvingMock(mockId) ||
        callstack.includes(url) ||
        ('redirect' in currentMock && callstack.includes(currentMock.redirect))
      if (isSelfImport) {
        const node = await this.fetchModule(injectQuery(url, '_vitest_original'))
        return this._cachedRequest(node.url, node, callstack, metadata)
      }
      // mocked metadata comes from a manual or redirect mock and has no code to automock
      const isAutoMock = currentMock.type === 'automock' || currentMock.type === 'autospy'
      if (isAutoMock) {
        const freshNode = await this.fetchModule(injectQuery(url, '_vitest_original'))
        mocked = await this.mocker.requestWithMockedModule(url, freshNode, callstack, currentMock)
      } else {
        mocked = await this.mocker.requestWithMockedModule(url, mod, callstack, currentMock)
      }
    } else {
      mocked = await this.mocker.mockedRequest(url, mod, callstack)
    }

    if (typeof mocked === 'string') {
      const node = await this.fetchModule(mocked)
      return this._cachedRequest(mocked, node, callstack, metadata)
    }
    if (mocked != null && typeof mocked === 'object') {
      return mocked
    }
    return this._cachedRequest(url, mod, callstack, metadata)
  }

  /** @internal */
  public _invalidateSubTreeById(ids: string[], invalidated = new Set<string>()): void {
    for (const id of ids) {
      if (invalidated.has(id)) {
        continue
      }
      const node = this.evaluatedModules.getModuleById(id)
      if (!node) {
        continue
      }
      invalidated.add(id)
      const subIds = Array.from(this.evaluatedModules.idToModuleMap)
        .filter(([, mod]) => mod.importers.has(id))
        .map(([key]) => key)
      if (subIds.length) {
        this._invalidateSubTreeById(subIds, invalidated)
      }
      this.evaluatedModules.invalidateModule(node)
    }
  }
}

export interface VitestModuleRunnerOptions {
  transport: VitestTransportOptions
  evaluator: VitestModuleEvaluator | LoaderEvaluator
  evaluatedModules: EvaluatedModules
  getWorkerState: () => WorkerGlobalState
  mocker?: VitestMocker
  vm?: VitestVmOptions
  /**
   * @internal
   */
  traces?: Traces
  spyModule?: typeof import('@vitest/spy')
  createImportMeta?: CreateImportMeta
}

export interface VitestVmOptions {
  context: vm.Context
  externalModulesExecutor: ExternalModulesExecutor
}
