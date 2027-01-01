import type { ManualMockedModule, MockedModule } from '@vitest/mocker'
import type { EvaluatedModuleNode, EvaluatedModules } from 'vite/module-runner'
import { AsyncLocalStorage } from 'node:async_hooks'
import { SyncRequestError } from './utils'

interface FactoryContext {
  mockId: string
}

interface PendingFactory {
  promise: Promise<any>
  // ids of modules and mocks that wait for this factory
  waiting: Set<string>
}

export interface MockFactoriesOptions {
  evaluatedModules: EvaluatedModules
  // the id of the module node that has the exports of a mock
  getMockPath: (id: string) => string
  // the exports that the test reads, a read of a name that the factory did not return throws
  createExports: (exports: any, mock: ManualMockedModule) => any
}

/**
 * Runs the factories of `vi.mock`. A factory that returns an object is done at once,
 * a factory that returns a promise makes the modules that import its mock wait.
 */
export class MockFactories {
  // factories that run in the current async context, the innermost is last
  private contexts = new AsyncLocalStorage<FactoryContext[]>()
  private pending = new Map<string, PendingFactory>()

  constructor(private options: MockFactoriesOptions) {}

  private getMockId(mock: MockedModule): string {
    return this.options.getMockPath(mock.id)
  }

  getExports(mock: MockedModule): Record<string, any> | undefined {
    return this.options.evaluatedModules.getModuleById(this.getMockId(mock))?.exports
  }

  /**
   * Returns the exports of the factory, or a promise if the factory is async.
   */
  resolve(mock: ManualMockedModule): any {
    const mockId = this.getMockId(mock)
    const node = this.ensureModule(mockId, this.options.getMockPath(mock.url))
    if (node.exports) {
      return node.exports
    }
    const running = this.pending.get(mockId)
    if (running) {
      return running.promise
    }
    const contexts = this.contexts.getStore() ?? []
    const factory: PendingFactory = {
      promise: Promise.resolve(),
      waiting: new Set(contexts.map((context) => context.mockId)),
    }
    this.pending.set(mockId, factory)
    const done = () => {
      if (this.pending.get(mockId) === factory) {
        this.pending.delete(mockId)
      }
      if (!this.pending.size) {
        // an enabled storage slows down every promise on Node 22
        this.contexts.disable()
      }
    }
    let exports: any
    try {
      exports = this.contexts.run([...contexts, { mockId }], () => mock.resolve())
    } catch (error) {
      done()
      throw toFactoryError(error)
    }
    if (typeof exports?.then === 'function') {
      factory.promise = Promise.resolve(exports)
        .then(
          (result) => (node.exports = this.options.createExports(result, mock)),
          (error) => {
            throw toFactoryError(error)
          },
        )
        .finally(done)
      return factory.promise
    }
    done()
    return (node.exports = this.options.createExports(exports, mock))
  }

  private ensureModule(id: string, url: string): EvaluatedModuleNode {
    const node = this.options.evaluatedModules.ensureModule(id, url)
    node.meta = { id, url, code: '', file: null, invalidate: false }
    return node
  }

  // a new mock or `vi.unmock` removes the result of the factory
  invalidate(id: string): void {
    const mockId = this.options.getMockPath(id)
    this.pending.delete(mockId)
    const node = this.options.evaluatedModules.getModuleById(mockId)
    if (node) {
      this.options.evaluatedModules.invalidateModule(node)
      node.mockedExports = undefined
    }
  }

  // the module with the id waits for the promise of the factory
  addWaiter(mock: MockedModule, id: string): void {
    this.pending.get(this.getMockId(mock))?.waiting.add(id)
  }

  // the code that runs now is in a factory that did not finish
  isRunning(): boolean {
    return !!this.contexts.getStore()?.some((context) => this.pending.has(context.mockId))
  }

  /**
   * The factory of the mock runs in the current async context, or it waits for a factory
   * that runs in it. Such imports get the original module.
   */
  isResolving(mock: MockedModule): boolean {
    const mockId = this.getMockId(mock)
    if (!this.pending.has(mockId)) {
      return false
    }
    const factories = this.current()
    return factories.includes(mockId) || this.waitsFor(mockId, factories)
  }

  // the module with the id waits for a factory that runs in the current async context
  isWaiting(id: string): boolean {
    return this.waitsFor(id, this.current())
  }

  private current(): string[] {
    return (this.contexts.getStore() ?? []).map((context) => context.mockId)
  }

  private waitsFor(id: string, factories: string[]): boolean {
    const queue = [...factories]
    const visited = new Set(factories)
    // a factory that waits for the current one makes everything that waits for it wait too
    while (queue.length) {
      const waiting = this.pending.get(queue.pop()!)?.waiting
      if (waiting?.has(id)) {
        return true
      }
      waiting?.forEach((waiter) => {
        if (this.pending.has(waiter) && !visited.has(waiter)) {
          visited.add(waiter)
          queue.push(waiter)
        }
      })
    }
    return false
  }
}

// the hint of the mocker about hoisted variables does not apply to these errors
function toFactoryError(error: unknown): unknown {
  return error instanceof Error && error.cause instanceof SyncRequestError ? error.cause : error
}
