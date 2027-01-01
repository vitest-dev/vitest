import v8 from 'node:v8'
import vm from 'node:vm'
import { MockerRegistry } from '@vitest/mocker'
import { normalize } from 'pathe'
import { describe, expect, test, vi } from 'vitest'

v8.setFlagsFromString('--expose-gc')
const gc = vm.runInNewContext('gc')

async function countAlive(refs: WeakRef<object>[]): Promise<number> {
  let alive = refs.length
  for (let attempt = 0; attempt < 10 && alive > 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    gc()
    alive = refs.filter((ref) => ref.deref()).length
  }
  return alive
}

describe('MockerRegistry', () => {
  test('delete(url) removes entries from both url and id maps', () => {
    const registry = new MockerRegistry()
    registry.register('automock', './a', '/project/src/a.ts', '/src/a.ts')
    registry.register('autospy', './b', '/project/src/b.ts', '/src/b.ts')
    registry.register('redirect', './c', '/project/src/c.ts', '/src/c.ts', '/__mocks__/c.ts')
    registry.register('manual', './d', '/project/src/d.ts', '/src/d.ts', () => ({ ok: true }))

    expect(registry.size).toBe(4)

    for (const key of ['a', 'b', 'c', 'd']) {
      const url = `/src/${key}.ts`
      const id = `/project/src/${key}.ts`
      expect(registry.get(url)).toBeDefined()
      expect(registry.getById(id)).toBeDefined()

      registry.delete(url)

      expect(registry.get(url)).toBeUndefined()
      expect(registry.getById(id)).toBeUndefined()
      expect(registry.has(url)).toBe(false)
    }

    expect(registry.size).toBe(0)
    expect([...registry.keys()]).toEqual([])
  })

  test('deleteById(id) removes entries from both id and url maps', () => {
    const registry = new MockerRegistry()
    registry.register('automock', './a', '/project/src/a.ts', '/src/a.ts')
    registry.register('autospy', './b', '/project/src/b.ts', '/src/b.ts')
    registry.register('redirect', './c', '/project/src/c.ts', '/src/c.ts', '/__mocks__/c.ts')
    registry.register('manual', './d', '/project/src/d.ts', '/src/d.ts', () => ({ ok: true }))

    for (const key of ['a', 'b', 'c', 'd']) {
      const url = `/src/${key}.ts`
      const id = `/project/src/${key}.ts`
      expect(registry.get(url)).toBeDefined()
      expect(registry.getById(id)).toBeDefined()

      registry.deleteById(id)

      expect(registry.getById(id)).toBeUndefined()
      expect(registry.get(url)).toBeUndefined()
      expect(registry.has(url)).toBe(false)
    }

    expect(registry.size).toBe(0)
    expect([...registry.keys()]).toEqual([])
  })

  test('delete, deleteById, and clear reset ManualMockedModule.cache', () => {
    const registry = new MockerRegistry()

    const mockA = registry.register('manual', './a', '/id/a.ts', '/url/a.ts', () => ({ a: 1 }))
    expect(mockA.resolve()).toEqual({ a: 1 })
    expect(mockA.cache).toEqual({ a: 1 })
    registry.delete('/url/a.ts')
    expect(mockA.cache).toBeUndefined()

    const mockB = registry.register('manual', './b', '/id/b.ts', '/url/b.ts', () => ({ b: 2 }))
    expect(mockB.resolve()).toEqual({ b: 2 })
    expect(mockB.cache).toEqual({ b: 2 })
    registry.deleteById('/id/b.ts')
    expect(mockB.cache).toBeUndefined()

    const mockC = registry.register('manual', './c', '/id/c.ts', '/url/c.ts', () => ({ c: 3 }))
    expect(mockC.resolve()).toEqual({ c: 3 })
    expect(mockC.cache).toEqual({ c: 3 })
    registry.clear()
    expect(mockC.cache).toBeUndefined()
    expect(registry.get('/url/c.ts')).toBeUndefined()
    expect(registry.getById('/id/c.ts')).toBeUndefined()
  })

  test('delete, deleteById, and clear release manual mock instances, factories, and cached exports', async () => {
    const registry = new MockerRegistry()
    const refs: WeakRef<object>[] = []

    for (let i = 0; i < 40; i++) {
      ;(() => {
        const capturedState = { index: i }
        const factory = () => ({ exported: capturedState })
        const mock = registry.register(
          'manual',
          `./m-${i}`,
          `/id/m-${i}.ts`,
          `/url/m-${i}.ts`,
          factory,
        )
        const resolved = mock.resolve()
        refs.push(
          new WeakRef(mock),
          new WeakRef(capturedState),
          new WeakRef(factory),
          new WeakRef(resolved),
        )
      })()

      const mode = i % 3
      if (mode === 0) {
        registry.delete(`/url/m-${i}.ts`)
      } else if (mode === 1) {
        registry.deleteById(`/id/m-${i}.ts`)
      } else {
        registry.clear()
      }
    }

    expect(await countAlive(refs)).toBe(0)
    expect(registry.size).toBe(0)
  })

  test('vi.doUnmock removes the mock from both id and url lookups on the runtime mocker', async () => {
    vi.doMock('../fixtures/hello-mock', () => ({
      HelloWorld: class {
        hello() {
          return 'mocked'
        }
      },
    }))

    const mockedMod = await import('../fixtures/hello-mock')
    expect(new mockedMod.HelloWorld().hello()).toBe('mocked')

    const runtimeMocker = (globalThis as any).__vitest_mocker__
    const resolved = await runtimeMocker.resolveId(
      '../fixtures/hello-mock',
      normalize(import.meta.filename),
    )
    expect(runtimeMocker.getDependencyMock(resolved.id)).toBeDefined()
    expect(runtimeMocker.getDependencyMockByUrl(resolved.url)).toBeDefined()

    vi.doUnmock('../fixtures/hello-mock')
    await runtimeMocker.resolveMocks()

    expect(runtimeMocker.getDependencyMock(resolved.id)).toBeUndefined()
    expect(runtimeMocker.getDependencyMockByUrl(resolved.url)).toBeUndefined()

    const actualMod = await import('../fixtures/hello-mock')
    expect(new actualMod.HelloWorld().hello()).toBe('Hello World!')
  })

  test('late-resolving evicted async doMock does not overwrite replacement mock exports', async () => {
    let factoryStarted!: () => void
    const started = new Promise<void>((resolve) => {
      factoryStarted = resolve
    })
    let resolveFirst!: (value: { HelloWorld: new () => { hello: () => string } }) => void
    vi.doMock(
      '../fixtures/hello-mock',
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
          factoryStarted()
        }),
    )

    const firstImport = import('../fixtures/hello-mock')
    await started

    const runtimeMocker = (globalThis as any).__vitest_mocker__
    vi.doMock('../fixtures/hello-mock', () => ({
      HelloWorld: class {
        hello() {
          return 'second-mock'
        }
      },
    }))
    await runtimeMocker.resolveMocks()

    resolveFirst({
      HelloWorld: class {
        hello() {
          return 'first-mock'
        }
      },
    })

    const firstMod = await firstImport
    expect(new firstMod.HelloWorld().hello()).toBe('first-mock')

    const secondMod = await import('../fixtures/hello-mock')
    expect(new secondMod.HelloWorld().hello()).toBe('second-mock')

    vi.doUnmock('../fixtures/hello-mock')
    await runtimeMocker.resolveMocks()
  })
})
