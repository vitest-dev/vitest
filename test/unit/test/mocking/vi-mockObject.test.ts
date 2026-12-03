import { expect, test, vi } from 'vitest'

test('vi.mockObject() mocks methods', () => {
  const mocked = mockModule()

  expect(mocked.method.name).toBe('method')
  expect(mocked.Class.name).toBe('Class')
  expect(mocked.method()).toBe(undefined)
  expect(new mocked.Class()).toBeInstanceOf(mocked.Class)
})

test('when properties are spied, they keep the implementation', () => {
  const module = mockModule('autospy')
  expect(module.method()).toBe(42)
  expect(module.method).toHaveBeenCalled()

  const instance = new module.Class()
  expect(instance.method()).toBe(42)
  expect(instance.method).toHaveBeenCalled()
  expect(module.Class.prototype.method).toHaveBeenCalledTimes(1)

  vi.mocked(instance.method).mockReturnValue(100)
  expect(instance.method()).toBe(100)
  expect(module.Class.prototype.method).toHaveBeenCalledTimes(2)

  vi.mocked(instance.method).mockReset()
  expect(instance.method()).toBe(42)
  expect(module.Class.prototype.method).toHaveBeenCalledTimes(3)
})

test('vi.restoreAllMocks() does not affect mocks', () => {
  const mocked = mockModule()

  vi.restoreAllMocks()

  expect(mocked.method()).toBe(undefined)
  expect(new mocked.Class()).toBeInstanceOf(mocked.Class)
})

test('vi.mockRestore() does not affect mocks', () => {
  const mocked = mockModule()

  vi.mocked(mocked.method).mockRestore()

  expect(mocked.method()).toBe(undefined)
  expect(new mocked.Class()).toBeInstanceOf(mocked.Class)
})

test('vi.mockRestore() on respied method does not restore it to the original', async ({
  annotate,
}) => {
  await annotate('https://github.com/vitest-dev/vitest/issues/8319', 'issue')

  const mocked = mockModule()
  const spy = vi.spyOn(mocked, 'method')

  expect(mocked.method()).toBe(undefined)

  spy.mockRestore()

  expect(mocked.method()).toBe(undefined)
})

test('instance mocks are independently tracked, but prototype shares the state', () => {
  const { Class } = mockModule()
  const t1 = new Class()
  const t2 = new Class()
  t1.method()
  expect(t1.method).toHaveBeenCalledTimes(1)
  t2.method()
  expect(t1.method).toHaveBeenCalledTimes(1)
  expect(t2.method).toHaveBeenCalledTimes(1)
  expect(Class.prototype.method).toHaveBeenCalledTimes(2)

  vi.resetAllMocks()
  t1.method()
  expect(t1.method).toHaveBeenCalledTimes(1)
  t2.method()
  expect(t1.method).toHaveBeenCalledTimes(1)
  expect(t2.method).toHaveBeenCalledTimes(1)
  expect(Class.prototype.method).toHaveBeenCalledTimes(2)

  vi.mocked(t1.method).mockReturnValue(100)
  t1.method()
  expect(t1.method).toHaveBeenCalledTimes(2)
  // tracks methods even when t1.method implementation is overridden
  expect(Class.prototype.method).toHaveBeenCalledTimes(3)
})

test('clearAllMocks clears instance and prototype state', () => {
  const { Class } = mockModule()
  const instance = new Class()
  vi.clearAllMocks()

  instance.method()
  expect(instance.method).toHaveBeenCalledOnce()
  expect(Class.prototype.method).toHaveBeenCalledOnce()

  vi.clearAllMocks()

  expect(instance.method).not.toHaveBeenCalled()
  expect(Class.prototype.method).not.toHaveBeenCalled()
})

test('resetAllMocks resets uncalled prototype configuration', () => {
  const { Class } = mockModule()
  Class.prototype.method.mockReturnValue(42)

  vi.resetAllMocks()

  expect(new Class().method()).toBe(undefined)
})

test('instance methods and prototype method share the state', () => {
  const { Class } = mockModule()
  const t1 = vi.mocked(new Class())

  expect(t1.method.mock).toEqual(Class.prototype.method.mock)

  t1.method('hello world', Symbol.for('example'))

  expect(t1.method.mock.calls[0][0]).toBe('hello world')
  expect(t1.method.mock.calls[0][1]).toBe(Symbol.for('example'))

  expect(t1.method.mock.instances[0]).toBe(t1)
  expect(t1.method.mock.contexts[0]).toBe(t1)
  expect(t1.method.mock.results[0]).toEqual({
    type: 'return',
    value: undefined,
  })

  expect(Class.prototype.method.mock.calls[0][0]).toBe('hello world')
  expect(Class.prototype.method.mock.calls[0][1]).toBe(Symbol.for('example'))

  expect(t1.method.mock).toEqual(Class.prototype.method.mock)

  const t2 = vi.mocked(new Class())

  t2.method('bye world')

  expect(t1.method).toHaveBeenCalledTimes(1)
  expect(t2.method).toHaveBeenCalledTimes(1)

  expect(t2.method.mock.calls[0][0]).toBe('bye world')
  // note that Class.prototype.method keeps accumulating state
  expect(Class.prototype.method.mock.calls[1][0]).toBe('bye world')
})

test('instance methods inherit the implementation, but can override the local ones', () => {
  const { Class } = mockModule()
  const t1 = vi.mocked(new Class())
  const t2 = vi.mocked(new Class())

  t1.method.mockReturnValue(100)
  expect(t1.method()).toBe(100)
  expect(t1.method).toHaveBeenCalled()
  expect(t2.method).not.toHaveBeenCalled()

  expect(Class.prototype.method).toHaveBeenCalledTimes(1)

  Class.prototype.method.mockReturnValue(200)
  expect(t1.method()).toBe(100)
  expect(t2.method()).toBe(200)

  expect(Class.prototype.method).toHaveBeenCalledTimes(3)

  vi.resetAllMocks()

  expect(t1.method()).toBe(undefined)
  expect(t2.method()).toBe(undefined)

  Class.prototype.method.mockReturnValue(300)

  expect(t1.method()).toBe(300)
  expect(t2.method()).toBe(300)
})

test('vi.mockReset() does not break inherited properties', () => {
  const { Class } = mockModule()
  const instance1 = new Class()

  expect(instance1.method()).toBe(undefined)

  expect(instance1.method).toHaveBeenCalledTimes(1)
  expect(Class.prototype.method).toHaveBeenCalledTimes(1)

  vi.mocked(instance1.method).mockReturnValue(100)

  expect(instance1.method()).toBe(100)

  expect(instance1.method).toHaveBeenCalledTimes(2)
  expect(Class.prototype.method).toHaveBeenCalledTimes(2)

  vi.resetAllMocks()

  expect(instance1.method()).toBe(undefined)

  expect(instance1.method).toHaveBeenCalledTimes(1)
  expect(Class.prototype.method).toHaveBeenCalledTimes(1)

  const instance2 = new Class()
  const instance3 = new Class()

  instance2.method()

  expect(instance2.method).not.toBe(instance3.method)

  expect(instance2.method).toHaveBeenCalledTimes(1)
  expect(instance3.method).toHaveBeenCalledTimes(0)
})

test('the array is empty by default', () => {
  const { array } = vi.mockObject({
    array: [1, 2, 3],
  })
  expect(array).toEqual([])
})

test('the array is not empty when spying', () => {
  const { array } = vi.mockObject(
    {
      array: [
        1,
        'text',
        () => 42,
        {
          property: 'static',
          answer() {
            return 42
          },
          array: [1],
        },
      ] as const,
    },
    { spy: true },
  )

  expect(array).toHaveLength(4)
  expect(array[0]).toBe(1)
  expect(array[1]).toBe('text')
  expect(vi.isMockFunction(array[2])).toBe(true)
  expect(array[2]()).toBe(42)
  expect(array[3].property).toBe('static')
  expect(array[3].answer()).toBe(42)
  expect(array[3].answer).toHaveBeenCalled()
  expect(array[3].array).toEqual([1])
})

test.each(['automock', 'autospy'] as const)(
  '%s does not change the prototype chain of generator functions',
  async (type) => {
    function* generator() {
      yield 1
    }
    async function* asyncGenerator() {
      yield 1
    }
    const generatorParent = Object.getPrototypeOf(generator.prototype)
    const asyncGeneratorParent = Object.getPrototypeOf(asyncGenerator.prototype)

    const mocked = vi.mockObject({ generator, asyncGenerator }, { spy: type === 'autospy' })
    mocked.generator.mockReset()
    mocked.asyncGenerator.mockReset()
    mocked.generator.mockImplementation(function* () {})
    mocked.asyncGenerator.mockImplementation(async function* () {})

    expect(Object.getPrototypeOf(generator.prototype)).toBe(generatorParent)
    expect(Object.getPrototypeOf(asyncGenerator.prototype)).toBe(asyncGeneratorParent)
    expect([...generator()]).toEqual([1])
    expect(await Array.fromAsync(asyncGenerator())).toEqual([1])
  },
)

test('autospy does not change the prototype chain of a function without prototype methods', () => {
  function Base() {}
  Base.prototype.greet = function () {
    return 'hello'
  }
  function Child() {}
  Child.prototype = Object.create(Base.prototype)

  const mocked = vi.mockObject({ Child }, { spy: true })
  mocked.Child.mockImplementation(() => {})

  expect(Object.getPrototypeOf(Child.prototype)).toBe(Base.prototype)
})

test.each(['automock', 'autospy'] as const)(
  '%s mocks prototype methods of a class with a custom tag',
  (type) => {
    class Store {
      get [Symbol.toStringTag]() {
        return 'Store'
      }

      get(key: string) {
        return key
      }
    }

    const mocked = vi.mockObject({ Store }, { spy: type === 'autospy' })
    const store = new mocked.Store()

    expect(store.get('key')).toBe(type === 'autospy' ? 'key' : undefined)
    expect(mocked.Store.prototype.get).toHaveBeenCalledWith('key')
  },
)

test('autospy ignores inherited constructor and string-coercing setters', () => {
  const proto = { constructor: function EnvCtor() {} }
  const envLike = Object.create(proto) as Record<string, any>
  const coerced: Record<string, string> = {}
  const proxy = new Proxy(envLike, {
    set(target, key, value) {
      coerced[String(key)] = String(value)
      return Reflect.set(target, key, String(value))
    },
  })

  const setterTarget = new Proxy<Record<string, any>>(
    { coercedFn: () => 1 },
    {
      set(target, key, value) {
        return Reflect.set(target, key, String(value))
      },
    },
  )

  const mocked = vi.mockObject({ env: proxy, setterTarget }, { spy: true })
  expect(Object.hasOwn(mocked.env, 'constructor')).toBe(false)
  expect(Object.hasOwn(coerced, 'constructor')).toBe(false)
  expect(typeof mocked.setterTarget.coercedFn).toBe('string')
})

function mockModule(type: 'automock' | 'autospy' = 'automock') {
  return vi.mockObject(
    {
      [Symbol.toStringTag]: 'Module',
      __esModule: true,
      method(..._args: any[]) {
        return 42
      },
      Class: class {
        method(..._args: any[]) {
          return 42
        }
      },
    },
    { spy: type === 'autospy' },
  )
}
