import type { ManualMockedModule, MockedModule, MockerRegistry } from '@vitest/mocker'
import type { LinkedMockPath } from '../../types/linker'
import type { MockFactory, MockOptions } from '../../types/mocker'
import type { ModuleLoader } from './moduleLoader/loader'
import type { PendingFactory } from './moduleMocker'
import { isAbsolute } from 'node:path'
import { normalizeModuleId } from './bareModuleMocker'
import { SyncRequestError } from './moduleLoader/utils'
import { VitestMocker } from './moduleMocker'

/**
 * The mocker of the linked module runner. A factory that returns an object runs synchronously.
 */
export class VitestLinkedMocker extends VitestMocker {
  // the runners that share this mocker share the modules
  public loader?: ModuleLoader

  private getLoader(): ModuleLoader {
    if (!this.loader) {
      throw new Error('[vitest] The module loader is not initialized.')
    }
    return this.loader
  }

  private registryVersion = 0
  private mockedKeys = new Set<string>()
  private mockedKeysRegistry: MockerRegistry | undefined
  private mockedKeysVersion = -1

  public override mockPath(...args: Parameters<VitestMocker['mockPath']>): void {
    super.mockPath(...args)
    this.registryVersion++
  }

  public override unmockPath(id: string): void {
    super.unmockPath(id)
    this.registryVersion++
  }

  public override reset(): void {
    super.reset()
    this.registryVersion++
  }

  public override queueMock(
    id: string,
    importer: string,
    factoryOrOptions?: MockFactory | MockOptions,
  ): void {
    super.queueMock(id, importer, factoryOrOptions)
    this.registerResolvedMocks()
  }

  public override queueUnmock(id: string, importer: string): void {
    super.queueUnmock(id, importer)
    this.registerResolvedMocks()
  }

  // the server resolved the paths of static calls, so they apply before the next import
  private registerResolvedMocks(): void {
    const pending = VitestMocker.pendingIds
    if (this.registeringMocks || !this.loader) {
      return
    }
    const loader = this.loader
    const paths = pending.map((mock) => loader.getResolvedMock(mock.importer, mock.id))
    if (paths.includes(undefined)) {
      return
    }
    const mocks = pending.splice(0)
    mocks.forEach((mock, index) => {
      const { id, url, external } = this.toMockPath(mock.id, paths[index])
      if (mock.action === 'unmock') {
        this.unmockPath(id)
      } else {
        this.mockPath(mock.id, id, url, external, mock.type, mock.factory)
      }
    })
  }

  // like `resolveId` with the result of the server
  private toMockPath(
    rawId: string,
    resolved: LinkedMockPath | null | undefined,
  ): { id: string; url: string; external: string | null } {
    if (!resolved) {
      const id = normalizeModuleId(rawId)
      return { id, url: rawId, external: id }
    }
    const external =
      !isAbsolute(resolved.file) || this.isModuleDirectory(resolved.file)
        ? normalizeModuleId(rawId)
        : null
    return { id: normalizeModuleId(resolved.id), url: resolved.url, external }
  }

  // the ids and urls of the mocks, the loader checks them for every import
  private getMockedKeys(): Set<string> {
    const registry = this.getMockerRegistry()
    if (registry !== this.mockedKeysRegistry || this.registryVersion !== this.mockedKeysVersion) {
      this.mockedKeysRegistry = registry
      this.mockedKeysVersion = this.registryVersion
      this.mockedKeys = new Set(this.getRegisteredMocks().flatMap((mock) => [mock.id, mock.url]))
    }
    return this.mockedKeys
  }

  public resolvePendingMocks(): Promise<void> | undefined {
    if (VitestMocker.pendingIds.length || this.registeringMocks) {
      return this.resolveMocks()
    }
  }

  public hasRegisteredMocks(): boolean {
    return this.getMockedKeys().size > 0
  }

  public getRegisteredMocks(): MockedModule[] {
    const registry = this.getMockerRegistry()
    return Array.from(registry.keys()).flatMap((url) => this.getMock(undefined, url) ?? [])
  }

  public findMock(id: string | undefined, url: string | undefined): MockedModule | undefined {
    const keys = this.getMockedKeys()
    if (
      (id === undefined || !keys.has(id)) &&
      (url === undefined || !keys.has(url)) &&
      !id?.startsWith('//')
    ) {
      return undefined
    }
    return this.getMock(id, url)
  }

  // the registry keeps the url of a removed mock, only the id is removed
  private getMock(id: string | undefined, url: string | undefined): MockedModule | undefined {
    const mock = id === undefined ? undefined : this.getDependencyMock(id)
    if (mock || url === undefined) {
      return mock
    }
    const byUrl = this.getDependencyMockByUrl(url)
    return byUrl && this.getDependencyMock(byUrl.id) === byUrl ? byUrl : undefined
  }

  public isExternalPath(path: string): boolean {
    return !isAbsolute(path) || this.isModuleDirectory(path)
  }

  public isWalkWaitingForFactory(id: string): boolean {
    return this.waitsForFactories(id)
  }

  public isInFactory(): boolean {
    return !!this.factoryContexts
      .getStore()
      ?.some((context) => this.pendingFactories.has(context.mockId))
  }

  public addFactoryWaiter(mock: MockedModule, id: string): void {
    this.pendingFactories.get(this.getMockPath(mock.id))?.waiting.add(id)
  }

  public getMockExports(mock: MockedModule): Record<string, any> | undefined {
    return this.evaluatedModules.getModuleById(this.getMockPath(mock.id))?.exports
  }

  /**
   * Returns the exports of the factory, or a promise if the factory is async.
   */
  public resolveFactory(mock: ManualMockedModule): any {
    const mockId = this.getMockPath(mock.id)
    const node = this.ensureModule(mockId, this.getMockPath(mock.url))
    if (node.exports) {
      return node.exports
    }
    const running = this.pendingFactories.get(mockId)
    if (running) {
      return running.promise
    }
    const contexts = this.factoryContexts.getStore() ?? []
    const factory: PendingFactory = {
      promise: Promise.resolve(),
      waiting: new Set(contexts.map((context) => context.mockId)),
    }
    this.pendingFactories.set(mockId, factory)
    const done = () => {
      if (this.pendingFactories.get(mockId) === factory) {
        this.pendingFactories.delete(mockId)
      }
      if (!this.pendingFactories.size) {
        this.factoryContexts.disable()
      }
    }
    let exports: any
    try {
      exports = this.factoryContexts.run([...contexts, { mockId, callstack: [mockId] }], () =>
        mock.resolve(),
      )
    } catch (error) {
      done()
      throw toFactoryError(error)
    }
    if (typeof exports?.then === 'function') {
      factory.promise = Promise.resolve(exports)
        .then(
          (result) => (node.exports = this.createMockExports(result, mock)),
          (error) => {
            throw toFactoryError(error)
          },
        )
        .finally(done)
      return factory.promise
    }
    done()
    return (node.exports = this.createMockExports(exports, mock))
  }

  public override importActual<T>(rawId: string, importer: string): Promise<T> {
    return this.getLoader().importActual(rawId, importer)
  }

  public override importMock(rawId: string, importer: string): Promise<any> {
    return this.getLoader().importMock(rawId, importer)
  }

  public requireActual<T>(rawId: string, importer: string): T {
    return this.getLoader().requireActual(rawId, importer)
  }

  public requireMock(rawId: string, importer: string): any {
    return this.getLoader().requireMock(rawId, importer)
  }
}

// the hint of the mocker about hoisted variables does not apply to these errors
function toFactoryError(error: unknown): unknown {
  return error instanceof Error && error.cause instanceof SyncRequestError ? error.cause : error
}
