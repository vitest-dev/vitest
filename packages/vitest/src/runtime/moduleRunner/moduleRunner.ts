import type vm from 'node:vm'
import type { EvaluatedModuleNode, EvaluatedModules, SSRImportMetadata } from 'vite/module-runner'
import type { WorkerGlobalState } from '../../types/worker'
import type { ExternalModulesExecutor } from '../external-executor'
import type { ModuleExecutionInfo } from './moduleDebug'
import type { VitestModuleEvaluator } from './moduleEvaluator'
import type { VitestTransportOptions } from './moduleTransport'
import type { TestModuleRunner } from './testModuleRunner'
import { dirname, join } from 'pathe'
import * as viteModuleRunner from 'vite/module-runner'
import { Traces } from '../../utils/traces'
import { VitestMocker } from './moduleMocker'
import { VitestTransport } from './moduleTransport'
import { injectQuery } from './utils'

export type CreateImportMeta = (
  modulePath: string,
) => viteModuleRunner.ModuleRunnerImportMeta | Promise<viteModuleRunner.ModuleRunnerImportMeta>
export const createNodeImportMeta: CreateImportMeta = (modulePath: string) => {
  if (!viteModuleRunner.createDefaultImportMeta) {
    throw new Error(`createNodeImportMeta is not supported in this version of Vite.`)
  }

  const defaultMeta = viteModuleRunner.createDefaultImportMeta(modulePath)
  const href = defaultMeta.url

  const importMetaResolver = createImportMetaResolver() ?? defaultMeta.resolve

  return {
    ...defaultMeta,
    main: false,
    resolve(id: string, parent?: string) {
      return importMetaResolver(id, parent ?? href)
    },
  }
}

function createImportMetaResolver() {
  if (!import.meta.resolve) {
    return
  }

  return (specifier: string, importer: string) => import.meta.resolve(specifier, importer)
}

// @ts-expect-error overriding private method
export class VitestModuleRunner extends viteModuleRunner.ModuleRunner implements TestModuleRunner {
  public mocker: VitestMocker
  public moduleExecutionInfo: ModuleExecutionInfo
  private _otel: Traces
  private _callstacks: WeakMap<EvaluatedModuleNode, string[]>
  private _transport: VitestTransport

  constructor(private vitestOptions: VitestModuleRunnerOptions) {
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
        rolldownRuntime: vitestOptions.rolldownRuntime,
      },
      options.evaluator,
    )
    this._callstacks = callstacks
    this._transport = transport
    this._otel = vitestOptions.traces || new Traces({ enabled: false })
    this.moduleExecutionInfo = options.getWorkerState().moduleExecutionInfo
    this.mocker =
      options.mocker ||
      new VitestMocker(this, {
        spyModule: options.spyModule,
        context: options.vm?.context,
        traces: this._otel,
        resolveId: (id, importer) => transport.resolveId(id, importer),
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
        const result = await this._transport.resolveId(rawId)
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
    return this.cachedModule(url, importer)
  }

  /**
   * Chunks import each other by a relative path, but Vite only finds loaded
   * modules by their full url, so it would request the chunk for every import.
   * @internal
   */
  public async cachedModule(url: string, importer?: string): Promise<EvaluatedModuleNode> {
    if (this.vitestOptions.rolldownRuntime && importer && url[0] === '.') {
      const chunk = this.evaluatedModules.getModuleById(join(dirname(importer), url))
      if (chunk?.meta) {
        return chunk
      }
    }
    // @ts-expect-error "cachedModule" is private
    return super.cachedModule(url, importer)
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
    const meta = mod.meta
    if (meta && 'mockedModule' in meta && typeof meta.mockedModule === 'string') {
      const mockId = this.mocker.getMockPath(meta.mockedModule)
      const currentMock = this.mocker.getDependencyMock(meta.mockedModule)
      // bypass mock and force "importActual" behavior when:
      // - mock was removed by doUnmock (stale mockedModule in meta)
      if (!currentMock) {
        const node = await this.fetchModule(injectQuery(url, '_vitest_original'))
        return this.cachedRequest(node.url, node, callstack, metadata, true)
      }
      // - self-import: mock factory/file is importing the module it's mocking
      const isSelfImport =
        callstack.includes(mockId) ||
        this.mocker.isResolvingMock(mockId) ||
        callstack.includes(url) ||
        ('redirect' in currentMock && callstack.includes(currentMock.redirect))
      if (isSelfImport) {
        const node = await this.fetchModule(injectQuery(url, '_vitest_original'))
        return this.cachedRequest(node.url, node, callstack, metadata, true)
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
  evaluator: VitestModuleEvaluator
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
  rolldownRuntime?: boolean
}

export interface VitestVmOptions {
  context: vm.Context
  externalModulesExecutor: ExternalModulesExecutor
}
