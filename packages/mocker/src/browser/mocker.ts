import type { CreateMockInstanceProcedure } from '../automocker'
import type { MockedModule, MockedModuleType } from '../registry'
import type { ModuleMockContext, ModuleMockOptions, TestModuleMocker } from '../types'
import type { ModuleMockerInterceptor } from './interceptor'
import { withTrailingSlash } from '@vitest/utils/helpers'
import { extname, join } from 'pathe'
import { mockObject } from '../automocker'
import { AutomockedModule, MockerRegistry, RedirectedModule } from '../registry'

const { now } = Date

export class ModuleMocker implements TestModuleMocker {
  protected registry: MockerRegistry = new MockerRegistry()

  private queue = new Set<Promise<void>>()
  private lastResolved: Promise<unknown> = Promise.resolve()
  private lastOperations = new Map<string, Promise<void>>()
  private mockedIds = new Set<string>()

  constructor(
    private interceptor: ModuleMockerInterceptor,
    private rpc: ModuleMockerRPC,
    private createMockInstance: CreateMockInstanceProcedure,
    private config: ModuleMockerConfig,
  ) {}

  public async prepare(): Promise<void> {
    if (!this.queue.size) {
      return
    }
    await Promise.all(this.queue.values())
  }

  public async resolveFactoryModule(id: string): Promise<Record<string | symbol, any>> {
    const mock = this.registry.get(id)
    if (!mock || mock.type !== 'manual') {
      throw new Error(
        `Mock ${id} wasn't registered. This is probably a Vitest error. Please, open a new issue with reproduction.`,
      )
    }
    const result = await mock.resolve()
    return result
  }

  public getFactoryModule(id: string): any {
    const mock = this.registry.get(id)
    if (!mock || mock.type !== 'manual') {
      throw new Error(
        `Mock ${id} wasn't registered. This is probably a Vitest error. Please, open a new issue with reproduction.`,
      )
    }
    if (!mock.cache) {
      throw new Error(
        `Mock ${id} wasn't resolved. This is probably a Vitest error. Please, open a new issue with reproduction.`,
      )
    }
    return mock.cache
  }

  public async invalidate(): Promise<void> {
    // a file can finish before its mocks are registered if it never imports them
    await Promise.allSettled(this.queue)
    const ids = Array.from(this.mockedIds)
    if (!ids.length) {
      return
    }
    await this.rpc.invalidate(ids)
    await this.interceptor.invalidate()
    this.registry.clear()
    this.lastOperations.clear()
  }

  public async importActual<T>(id: string, importer: string): Promise<T> {
    const resolved = await this.rpc.resolveId(id, importer)
    if (resolved == null) {
      throw new Error(`[vitest] Cannot resolve "${id}" imported from "${importer}"`)
    }
    const ext = extname(resolved.id)
    const url = new URL(resolved.url, this.getBaseUrl())
    const query = `_vitest_original&ext${ext}`
    const actualUrl = `${encodeLastLetter(url.pathname)}${
      url.search ? `${url.search}&${query}` : `?${query}`
    }${url.hash}`
    return this.wrapDynamicImport(() => import(/* @vite-ignore */ actualUrl)).then((mod) => {
      if (!resolved.optimized || typeof mod.default === 'undefined') {
        return mod
      }
      // vite injects this helper for optimized modules, so we try to follow the same behavior
      const m = mod.default
      return m?.__esModule
        ? m
        : {
            ...((typeof m === 'object' && !Array.isArray(m)) || typeof m === 'function' ? m : {}),
            default: m,
          }
    })
  }

  protected getBaseUrl(): string {
    return location.href
  }

  public async importMock<T>(rawId: string, importer: string): Promise<T> {
    await this.prepare()
    const { resolvedId, resolvedUrl, redirectUrl } = await this.rpc.resolveMock(rawId, importer, {
      mock: 'auto',
    })

    const mockUrl = this.resolveMockPath(cleanVersion(resolvedUrl))
    let mock = this.registry.get(mockUrl)

    if (!mock) {
      if (redirectUrl) {
        const resolvedRedirect = new URL(
          this.resolveMockPath(cleanVersion(redirectUrl)),
          this.getBaseUrl(),
        ).toString()
        mock = new RedirectedModule(rawId, resolvedId, mockUrl, resolvedRedirect)
      } else {
        mock = new AutomockedModule(rawId, resolvedId, mockUrl)
      }
    }

    if (mock.type === 'manual') {
      return (await mock.resolve()) as T
    }

    if (mock.type === 'automock' || mock.type === 'autospy') {
      const url = new URL(`/@id/${resolvedId}`, this.getBaseUrl())
      const query = url.search ? `${url.search}&t=${now()}` : `?t=${now()}`
      const moduleObject = await import(
        /* @vite-ignore */ `${url.pathname}${query}&mock=${mock.type}${url.hash}`
      )
      return this.mockObject(moduleObject, mock.type) as T
    }

    return import(/* @vite-ignore */ mock.redirect)
  }

  public mockObject(
    object: Record<string | symbol, any>,
    moduleType?: 'automock' | 'autospy',
  ): Record<string | symbol, any>
  public mockObject(
    object: Record<string | symbol, any>,
    mockExports: Record<string | symbol, any> | undefined,
    moduleType?: 'automock' | 'autospy',
  ): Record<string | symbol, any>
  public mockObject(
    object: Record<string | symbol, any>,
    mockExportsOrModuleType?: Record<string | symbol, any> | 'automock' | 'autospy',
    moduleType?: 'automock' | 'autospy',
  ): Record<string | symbol, any> {
    let mockExports: Record<string | symbol, any> | undefined
    if (mockExportsOrModuleType === 'automock' || mockExportsOrModuleType === 'autospy') {
      moduleType = mockExportsOrModuleType
      mockExports = undefined
    } else {
      mockExports = mockExportsOrModuleType
    }
    moduleType ??= 'automock'
    const result = mockObject(
      {
        globalConstructors: {
          Object,
          Function,
          Array,
          Map,
          RegExp,
        },
        createMockInstance: this.createMockInstance,
        type: moduleType,
      },
      object,
      mockExports,
    )
    return result
  }

  public getMockContext(): ModuleMockContext {
    return {
      callstack: null,
    }
  }

  public queueMock(
    rawId: string,
    importer: string,
    factoryOrOptions?: ModuleMockOptions | (() => any),
  ): void {
    const resolving = this.rpc.resolveMock(rawId, importer, {
      mock:
        typeof factoryOrOptions === 'function' ? 'factory' : factoryOrOptions?.spy ? 'spy' : 'auto',
    })
    this.enqueue(resolving, ({ redirectUrl, resolvedId, resolvedUrl, needsInterop, mockType }) => {
      const mockUrl = this.resolveMockPath(cleanVersion(resolvedUrl))
      return this.runInOrder(mockUrl, async () => {
        this.mockedIds.add(resolvedId)
        const factory =
          typeof factoryOrOptions === 'function'
            ? async () => {
                const data = await factoryOrOptions()
                // vite wraps all external modules that have "needsInterop" in a function that
                // merges all exports from default into the module object
                return needsInterop ? { default: data } : data
              }
            : undefined

        const mockRedirect =
          typeof redirectUrl === 'string'
            ? new URL(this.resolveMockPath(cleanVersion(redirectUrl)), this.getBaseUrl()).toString()
            : null

        let module: MockedModule
        if (mockType === 'manual') {
          module = this.registry.register('manual', rawId, resolvedId, mockUrl, factory!)
        }
        // autospy takes higher priority over redirect, so it needs to be checked first
        else if (mockType === 'autospy') {
          module = this.registry.register('autospy', rawId, resolvedId, mockUrl)
        } else if (mockType === 'redirect') {
          module = this.registry.register('redirect', rawId, resolvedId, mockUrl, mockRedirect!)
        } else {
          module = this.registry.register('automock', rawId, resolvedId, mockUrl)
        }

        await this.interceptor.register(module, importer)
      })
    })
  }

  public queueUnmock(id: string, importer: string): void {
    this.enqueue(this.rpc.resolveId(id, importer), async (resolved) => {
      if (!resolved) {
        return
      }
      const mockUrl = this.resolveMockPath(cleanVersion(resolved.url))
      await this.runInOrder(mockUrl, async () => {
        this.mockedIds.add(resolved.id)
        this.registry.delete(mockUrl)
        await this.interceptor.delete(mockUrl)
      })
    })
  }

  // modules are resolved in parallel, but the results are applied in the call order
  private enqueue<T>(resolving: Promise<T>, apply: (resolved: T) => Promise<void>): void {
    const previous = this.lastResolved
    this.lastResolved = Promise.allSettled([resolving, previous]).then(() => {})
    const promise = Promise.all([resolving, previous])
      .then(([resolved]) => apply(resolved))
      .finally(() => {
        this.queue.delete(promise)
      })
    this.queue.add(promise)
  }

  private runInOrder(mockUrl: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.lastOperations.get(mockUrl)
    const promise = previous ? previous.then(operation, operation) : operation()
    this.lastOperations.set(mockUrl, promise)
    return promise
  }

  // We need to await mock registration before importing the actual module
  // In case there is a mocked module in the import chain
  public wrapDynamicImport<T>(
    moduleFactory: (specifier?: unknown) => Promise<T>,
    specifier?: unknown,
    importer?: string,
  ): Promise<T> {
    if (typeof moduleFactory === 'function') {
      return this.prepare()
        .then(() => this.resolveDynamicImport(specifier, importer))
        .then((resolved) => moduleFactory(resolved))
    }
    return moduleFactory
  }

  // the browser requests a computed specifier by whatever URL the string
  // resolves to, so a mocked module is looked up by its resolved id
  public async resolveDynamicImport(specifier: unknown, importer?: string): Promise<unknown> {
    if (importer == null || !this.registry.size) {
      return specifier
    }
    const path = toResolvablePath(specifier, this.getBaseUrl())
    if (path == null) {
      return specifier
    }
    const resolved = await this.rpc.resolveId(path, importer).catch(() => null)
    const mock = resolved && this.registry.getById(resolved.id)
    if (!mock) {
      return specifier
    }
    return this.interceptor.getMockUrl?.(mock.url) ?? new URL(mock.url, this.getBaseUrl()).href
  }

  public getMockedModuleById(id: string): MockedModule | undefined {
    return this.registry.getById(id)
  }

  public reset(): void {
    this.registry.clear()
    this.mockedIds.clear()
    this.queue.clear()
    this.lastOperations.clear()
  }

  private resolveMockPath(path: string) {
    const config = this.config
    const fsRoot = join('/@fs/', config.root)

    // URL can be /file/path.js, but path is resolved to /file/path
    if (path.startsWith(withTrailingSlash(config.root))) {
      return path.slice(config.root.length)
    }

    if (path.startsWith(withTrailingSlash(fsRoot))) {
      return path.slice(fsRoot.length)
    }

    return path
  }
}

// Firefox ignores an import map rule if an already imported URL starts with its specifier,
// so the original module is imported by an equivalent URL that doesn't match the mocked one
// https://github.com/whatwg/html/issues/11875
function encodeLastLetter(pathname: string): string {
  return pathname.replace(
    /^(.*)(?<!%.?)([a-z])/i,
    (_, start: string, letter: string) => `${start}%${letter.charCodeAt(0).toString(16)}`,
  )
}

const versionRegexp = /(\?|&)v=\w{8}/
function cleanVersion(url: string) {
  return url.replace(versionRegexp, '')
}

const importQueryRE = /([?&])import=?(?:&|$)/
const trailingSeparatorRE = /[?&]$/

// Vite adds an `import` query to a computed specifier before the mocker sees it
function toResolvablePath(specifier: unknown, base: string): string | undefined {
  const value = specifier instanceof URL ? specifier.href : specifier
  if (typeof value !== 'string') {
    return
  }
  let path = value
  if (/^https?:\/\//.test(value)) {
    const url = new URL(value)
    if (url.origin !== new URL(base).origin) {
      return
    }
    path = decodeURI(url.pathname) + url.search
  }
  return path.replace(importQueryRE, '$1').replace(trailingSeparatorRE, '')
}

export interface ResolveIdResult {
  id: string
  url: string
  optimized: boolean
}

export interface ResolveMockResult {
  mockType: MockedModuleType
  resolvedId: string
  resolvedUrl: string
  redirectUrl?: string | null
  needsInterop?: boolean
}

export interface ModuleMockerRPC {
  invalidate: (ids: string[]) => Promise<void>
  resolveId: (id: string, importer: string) => Promise<ResolveIdResult | null>
  resolveMock: (
    id: string,
    importer: string,
    options: { mock: 'spy' | 'factory' | 'auto' },
  ) => Promise<ResolveMockResult>
}

export interface ModuleMockerConfig {
  root: string
}
