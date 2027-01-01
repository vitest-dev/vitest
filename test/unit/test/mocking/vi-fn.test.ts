import type { MockContext } from 'vitest'
import { describe, expect, test, vi } from 'vitest'

test('vi.fn() returns undefined by default', () => {
  const mock = vi.fn()
  expect(mock()).toBe(undefined)
})

test('vi.fn() calls implementation if it was passed down', () => {
  const mock = vi.fn(() => 3)
  expect(mock()).toBe(3)
})

test('vi.fn().mock cannot be overridden', () => {
  const mock = vi.fn()
  expect(() => (mock.mock = {} as any)).toThrow()
  expect(() => {
    // @ts-expect-error mock is not optional
    delete mock.mock
  }).toThrow()
})

describe('vi.fn() copies static properties', () => {
  test('vi.fn() copies static properties from functions', () => {
    function Example() {}
    Example.HELLO_WORLD = true

    const spy = vi.fn(Example)
    expect(Example.HELLO_WORLD).toBe(true)
    expect(spy.HELLO_WORLD).toBe(true)
  })

  test('vi.fn() copies static properties from classes', () => {
    class Example {
      static HELLO_WORLD = true
    }

    const spy = vi.fn(Example)
    expect(Example.HELLO_WORLD).toBe(true)
    expect(spy.HELLO_WORLD).toBe(true)
  })

  test('vi.fn() ignores "node.js.promisify" symbol', () => {
    const promisifySymbol = Symbol.for('nodejs.util.promisify.custom')
    class Example {
      static [promisifySymbol] = () => Promise.resolve(42)
    }

    const spy = vi.fn(Example)
    expect(spy[promisifySymbol]).toBe(undefined)
  })
})

describe('fn.length is consistent', () => {
  test('vi.fn() has correct length', () => {
    const fn0 = vi.fn(() => {})
    expect(fn0.length).toBe(0)

    const fnArgs = vi.fn((..._args) => {})
    expect(fnArgs.length).toBe(0)

    const fn1 = vi.fn((_arg1) => {})
    expect(fn1.length).toBe(1)

    const fn2 = vi.fn((_arg1, _arg2) => {})
    expect(fn2.length).toBe(2)

    const fn3 = vi.fn((_arg1, _arg2, _arg3) => {})
    expect(fn3.length).toBe(3)
  })

  test('vi.fn() always returns length of the initial implementation', () => {
    const fn = vi.fn<(...args: any[]) => void>((_arg) => {})

    expect(fn.length).toBe(1)

    fn.mockImplementationOnce(() => {})

    expect(fn.length).toBe(1)
    fn(1)
    expect(fn.length).toBe(1)

    fn.mockImplementation((_arg1, _arg2) => {})

    expect(fn.length).toBe(1)
    fn(1)
    expect(fn.length).toBe(1)

    fn.withImplementation(
      (_arg1, _arg2, _arg3) => {},
      () => {
        expect(fn.length).toBe(1)
      },
    )
  })
})

test('vi.fn() has overridable length', () => {
  const fn0 = vi.fn(() => {})
  // @ts-expect-error TS doesn't allow override
  fn0.length = 5
  expect(fn0.length).toBe(5)
})

describe('vi.fn() state', () => {
  test('vi.clearAllMocks() only clears mocks with dirty state', () => {
    const mocks = Array.from({ length: 100 }, () => vi.fn())
    mocks[49]()
    mocks.at(-1)!()

    const cleared: number[] = []
    for (const [index, mock] of mocks.entries()) {
      const mockClear = mock.mockClear
      mock.mockClear = function () {
        cleared.push(index)
        return mockClear.call(this)
      }
    }

    vi.clearAllMocks()

    expect(cleared).toEqual([49, 99])
  })

  // TODO: test when calls is not empty
  test('vi.fn() clears calls without a custom implementation', () => {
    const mock = vi.fn()
    const state = mock.mock

    assertStateEmpty(state)

    mock()

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: undefined }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: undefined }])
    expect(state.contexts).toEqual([undefined])
    expect(state.instances).toEqual([undefined])
    expect(state.lastCall).toEqual([])

    mock.mockClear()

    assertStateEmpty(state)

    mock()

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: undefined }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: undefined }])
    expect(state.contexts).toEqual([undefined])
    expect(state.instances).toEqual([undefined])
    expect(state.lastCall).toEqual([])

    vi.clearAllMocks()

    assertStateEmpty(state)
  })

  test('vi.fn() clears calls with a custom sync function implementation', () => {
    const mock = vi.fn(() => 42)
    const state = mock.mock

    assertStateEmpty(state)

    mock()

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: 42 }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 42 }])
    expect(state.contexts).toEqual([undefined])
    expect(state.instances).toEqual([undefined])
    expect(state.lastCall).toEqual([])

    mock.mockClear()

    assertStateEmpty(state)

    mock()

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: 42 }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 42 }])
    expect(state.contexts).toEqual([undefined])
    expect(state.instances).toEqual([undefined])
    expect(state.lastCall).toEqual([])

    vi.clearAllMocks()

    assertStateEmpty(state)
  })

  test('vi.fn() clears calls with a custom sync function implementation with context', () => {
    const mock = vi.fn(() => 42)
    const state = mock.mock

    assertStateEmpty(state)

    mock.call('context')

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: 42 }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 42 }])
    expect(state.contexts).toEqual(['context'])
    expect(state.instances).toEqual(['context'])
    expect(state.lastCall).toEqual([])

    mock.mockClear()

    assertStateEmpty(state)

    mock.call('context')

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: 42 }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 42 }])
    expect(state.contexts).toEqual(['context'])
    expect(state.instances).toEqual(['context'])
    expect(state.lastCall).toEqual([])

    vi.clearAllMocks()

    assertStateEmpty(state)
  })

  test('vi.fn() clears calls with a custom sync prototype function implementation', () => {
    const mock = vi.fn(function (this: any) {
      this.value = 42
      return 'return-string'
    })
    const state = mock.mock

    assertStateEmpty(state)

    mock.call({})

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: 'return-string' }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 'return-string' }])
    expect(state.contexts).toEqual([{ value: 42 }])
    expect(state.instances).toEqual([{ value: 42 }])
    expect(state.lastCall).toEqual([])

    mock.mockClear()

    assertStateEmpty(state)

    mock.call({})

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: 'return-string' }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 'return-string' }])
    expect(state.contexts).toEqual([{ value: 42 }])
    expect(state.instances).toEqual([{ value: 42 }])
    expect(state.lastCall).toEqual([])

    vi.clearAllMocks()

    assertStateEmpty(state)
  })

  test('vi.fn() clears calls with a custom sync class implementation', () => {
    const Mock = vi.fn(
      class {
        public value: number
        constructor() {
          this.value = 42
        }
      },
    )
    const state = Mock.mock

    assertStateEmpty(state)

    const mock1 = new Mock()

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: expect.any(Mock) }])
    expect(state.results).toEqual([{ type: 'return', value: { value: 42 } }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: { value: 42 } }])
    expect(state.contexts).toEqual([mock1])
    expect(state.instances).toEqual([mock1])
    expect(state.lastCall).toEqual([])

    Mock.mockClear()

    assertStateEmpty(state)

    const mock2 = new Mock()

    expect(state.calls).toEqual([[]])
    expect(state.results).toEqual([{ type: 'return', value: mock2 }])
    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: mock2 }])
    expect(state.contexts).toEqual([mock2])
    expect(state.instances).toEqual([mock2])
    expect(state.lastCall).toEqual([])

    vi.clearAllMocks()

    assertStateEmpty(state)
  })

  test('vi.fn() clears calls with a custom async function implementation', async () => {
    const mock = vi.fn(() => Promise.resolve(42))
    const state = mock.mock

    assertStateEmpty(state)

    const promise = mock()

    expect(state.calls).toEqual([[]])
    expect(state.settledResults).toEqual([{ type: 'incomplete', value: undefined }])
    expect(state.results).toEqual([{ type: 'return', value: expect.any(Promise) }])
    expect(state.contexts).toEqual([undefined])
    expect(state.instances).toEqual([undefined])
    expect(state.lastCall).toEqual([])

    await promise

    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 42 }])

    mock.mockClear()

    assertStateEmpty(state)

    const promise2 = mock()

    expect(state.calls).toEqual([[]])
    expect(state.settledResults).toEqual([{ type: 'incomplete', value: undefined }])
    expect(state.results).toEqual([{ type: 'return', value: expect.any(Promise) }])
    expect(state.contexts).toEqual([undefined])
    expect(state.instances).toEqual([undefined])
    expect(state.lastCall).toEqual([])

    await promise2

    expect(state.settledResults).toEqual([{ type: 'fulfilled', value: 42 }])

    vi.clearAllMocks()

    assertStateEmpty(state)
  })

  test('mockClear() and mockReset() truncate state arrays in place', async () => {
    class Target {
      value = 1
    }
    const Mock = vi.fn(function (this: unknown, arg?: unknown): unknown {
      if (new.target) {
        return new Target()
      }
      return arg
    })
    const { calls, contexts, instances, invocationCallOrder, results, settledResults } = Mock.mock

    const ctx = { id: 'ctx' }
    Mock.call(ctx, 'first')
    const constructed = new Mock('ctor')
    Mock.mockImplementationOnce(() => Promise.resolve('async'))
    await Mock('third')

    expect(calls).toHaveLength(3)
    expect(instances[1]).toBe(constructed)

    Mock.mockClear()

    expect(Mock.mock.calls).toBe(calls)
    expect(Mock.mock.contexts).toBe(contexts)
    expect(Mock.mock.instances).toBe(instances)
    expect(Mock.mock.invocationCallOrder).toBe(invocationCallOrder)
    expect(Mock.mock.results).toBe(results)
    expect(Mock.mock.settledResults).toBe(settledResults)
    assertStateEmpty(Mock.mock)

    Mock('after-clear')
    expect(calls).toEqual([['after-clear']])

    Mock.mockReset()

    expect(Mock.mock.calls).toBe(calls)
    expect(Mock.mock.contexts).toBe(contexts)
    expect(Mock.mock.instances).toBe(instances)
    expect(Mock.mock.invocationCallOrder).toBe(invocationCallOrder)
    expect(Mock.mock.results).toBe(results)
    expect(Mock.mock.settledResults).toBe(settledResults)
    assertStateEmpty(Mock.mock)
  })
})

describe('vi.fn() configuration', () => {
  test('vi.resetAllMocks() resets an uncalled once implementation', () => {
    const mock = vi.fn().mockReturnValueOnce(42)

    vi.resetAllMocks()

    expect(mock()).toBe(undefined)
  })

  test('vi.resetAllMocks() only resets mocks that were called or reconfigured', () => {
    const mocks = Array.from({ length: 100 }, () => vi.fn())
    mocks[10]()
    mocks[20].mockReturnValue(42)
    mocks[30].mockReturnValueOnce(42)
    mocks[40].mockName('named')
    mocks[50]()
    mocks[50].mockReturnValue(42)

    const reset: number[] = []
    for (const [index, mock] of mocks.entries()) {
      const mockReset = mock.mockReset
      mock.mockReset = function () {
        reset.push(index)
        return mockReset.call(this)
      }
    }

    vi.resetAllMocks()

    expect(reset.sort((a, b) => a - b)).toEqual([10, 20, 30, 40, 50])
    expect(mocks[20]()).toBe(undefined)
    expect(mocks[30]()).toBe(undefined)
    expect(mocks[40].getMockName()).toBe('vi.fn()')
  })

  test('vi.resetAllMocks() still resets a reconfigured mock after vi.clearAllMocks()', () => {
    const mock = vi.fn().mockReturnValue(42)

    vi.clearAllMocks()
    vi.resetAllMocks()

    expect(mock()).toBe(undefined)
  })

  test('vi.resetAllMocks() resets an implementation restored by withImplementation after mockReset()', () => {
    const mock = vi.fn().mockImplementation(() => 1)
    mock.withImplementation(
      () => 2,
      () => {
        mock.mockReset()
      },
    )
    expect(mock.getMockImplementation()?.()).toBe(1)

    vi.resetAllMocks()

    expect(mock.getMockImplementation()).toBe(undefined)
  })

  test('vi.resetAllMocks() resets a once implementation restored by withImplementation after mockReset()', () => {
    const mock = vi.fn().mockImplementationOnce(() => 1)
    mock.withImplementation(
      () => 2,
      () => {
        mock.mockReset()
      },
    )

    vi.resetAllMocks()

    expect(mock.getMockImplementation()).toBe(undefined)
  })

  test('vi.fn() resets the original mock implementation', () => {
    const mock = vi.fn(() => 42)
    expect(mock()).toBe(42)
    mock.mockReset()
    expect(mock()).toBe(42)
  })

  test('vi.fn() resets the mock implementation', () => {
    const mock = vi.fn().mockImplementation(() => 42)
    expect(mock()).toBe(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() returns undefined as a mock implementation', () => {
    const mock = vi.fn()
    expect(mock.getMockImplementation()).toBe(undefined)
  })

  test('vi.fn() returns implementation if it was set', () => {
    const implementation = () => 42
    const mock = vi.fn(implementation)
    expect(mock.getMockImplementation()).toBe(implementation)
  })

  test('vi.fn() returns mockImplementation if it was set', () => {
    const implementation = () => 42
    const mock = vi.fn().mockImplementation(implementation)
    expect(mock.getMockImplementation()).toBe(implementation)
  })

  test('vi.fn() returns mockOnceImplementation if it was set', () => {
    const implementation = () => 42
    const mock = vi.fn().mockImplementationOnce(implementation)
    expect(mock.getMockImplementation()).toBe(implementation)
  })

  test('vi.fn() returns withImplementation if it was set', () => {
    const implementation = () => 42
    const mock = vi.fn()
    mock.withImplementation(implementation, () => {
      expect(mock.getMockImplementation()).toBe(implementation)
    })
  })

  test('vi.fn() has a name', () => {
    const mock = vi.fn()
    expect(mock.getMockName()).toBe('vi.fn()')
    mock.mockName('test')
    expect(mock.getMockName()).toBe('test')
    mock.mockReset()
    expect(mock.getMockName()).toBe('vi.fn()')
    mock.mockName('test')
    expect(mock.getMockName()).toBe('test')
    vi.resetAllMocks()
    expect(mock.getMockName()).toBe('vi.fn()')
  })

  test('vi.fn() can reassign different implementations', () => {
    const mock = vi.fn(() => 42)
    expect(mock()).toBe(42)
    mock.mockReturnValueOnce(100).mockReturnValueOnce(55)
    expect(mock()).toBe(100)
    expect(mock()).toBe(55)
    expect(mock()).toBe(42)
    mock.mockReturnValue(66)
    expect(mock()).toBe(66)
  })
})

describe('vi.fn() restoration', () => {
  test('vi.fn() resets the original implementation in mock.mockRestore()', () => {
    const mock = vi.fn(() => 'hello')
    expect(mock()).toBe('hello')
    mock.mockRestore()
    expect(mock()).toBe('hello')
  })

  test("vi.fn() doesn't resets the added implementation in mock.mockRestore()", () => {
    const mock = vi.fn().mockImplementation(() => 'hello')
    expect(mock()).toBe('hello')
    mock.mockRestore()
    expect(mock()).toBe(undefined)
  })

  test("vi.fn() doesn't restore the original implementation in vi.restoreAllMocks()", () => {
    const mock = vi.fn(() => 'hello')
    expect(mock()).toBe('hello')
    vi.restoreAllMocks()
    expect(mock()).toBe('hello')
  })

  test("vi.fn() doesn't restore the added implementation in vi.restoreAllMocks()", () => {
    const mock = vi.fn().mockImplementation(() => 'hello')
    expect(mock()).toBe('hello')
    vi.restoreAllMocks()
    expect(mock()).toBe('hello')
  })
})

describe('vi.fn() implementations', () => {
  test('vi.fn() can throw an error in original implementation', () => {
    const mock = vi.fn(() => {
      throw new Error('hello world')
    })

    expect(() => mock()).toThrow('hello world')
    expect(mock.mock.results).toEqual([{ type: 'throw', value: new Error('hello world') }])
  })

  test('vi.fn() can throw an error in custom implementation', () => {
    const mock = vi.fn().mockImplementation(() => {
      throw new Error('hello world')
    })

    expect(() => mock()).toThrow('hello world')
    expect(mock.mock.results).toEqual([{ type: 'throw', value: new Error('hello world') }])
  })

  test('vi.fn() with mockReturnThis on a function', () => {
    const context = {}
    const mock = vi.fn()
    mock.mockReturnThis()
    expect(mock.call(context)).toBe(context)
  })

  test('vi.fn() with mockReturnThis on a class', () => {
    const Mock = vi.fn(class {})
    Mock.mockReturnThis()
    const mock = new Mock()
    expect(mock, 'has no effect on return value').toBeInstanceOf(Mock)
    expect(Mock.mock.contexts).toEqual([mock])
    expect(Mock.mock.instances).toEqual([mock])
  })

  test('vi.fn() stores an instance for every call', () => {
    const returned = { value: 42 }
    const Mock = vi.fn()
    const context = {}

    Mock.call(context)
    const instance = new Mock()
    Mock.mockImplementationOnce(
      class {
        constructor() {
          return returned
        }
      } as any,
    )
    const result = new Mock()

    expect(result).toBe(returned)
    expect(Mock.mock.instances).toHaveLength(3)
    expect(Mock.mock.instances[0]).toBe(context)
    expect(Mock.mock.instances[1]).toBe(instance)
    expect(Mock.mock.instances[2]).toBe(returned)
  })

  test('vi.fn() with mockReturnValue', () => {
    const mock = vi.fn()
    mock.mockReturnValue(42)
    expect(mock()).toBe(42)
    expect(mock()).toBe(42)
    expect(mock()).toBe(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockReturnValue overriding original mock', () => {
    const mock = vi.fn(() => 42)
    mock.mockReturnValue(100)
    expect(mock()).toBe(100)
    expect(mock()).toBe(100)
    expect(mock()).toBe(100)
    mock.mockReset()
    expect(mock()).toBe(42)
  })

  test('vi.fn() with mockReturnValue overriding another mock', () => {
    const mock = vi.fn().mockImplementation(() => 42)
    mock.mockReturnValue(100)
    expect(mock()).toBe(100)
    expect(mock()).toBe(100)
    expect(mock()).toBe(100)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockReturnValueOnce', () => {
    const mock = vi.fn()
    mock.mockReturnValueOnce(42)
    expect(mock()).toBe(42)
    expect(mock()).toBe(undefined)
    expect(mock()).toBe(undefined)
    mock.mockReturnValueOnce(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockReturnValueOnce overriding original mock', () => {
    const mock = vi.fn(() => 42)
    mock.mockReturnValueOnce(100)
    expect(mock()).toBe(100)
    expect(mock()).toBe(42)
    expect(mock()).toBe(42)
    mock.mockReset()
    expect(mock()).toBe(42)
  })

  test('vi.fn() with mockReturnValueOnce overriding another mock', () => {
    const mock = vi.fn().mockImplementation(() => 42)
    mock.mockReturnValueOnce(100)
    expect(mock()).toBe(100)
    expect(mock()).toBe(42)
    expect(mock()).toBe(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockThrow', async () => {
    const mock = vi.fn()
    mock.mockThrow(new Error('error'))
    expect(() => mock()).toThrow('error')
    expect(() => mock()).toThrow('error')
    expect(() => mock()).toThrow('error')
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn(class) with mockThrow', async () => {
    const Mock = vi.fn(class {})
    Mock.mockThrow(new Error('error'))
    expect(() => new Mock()).toThrow('error')
    expect(() => new Mock()).toThrow('error')
    expect(() => new Mock()).toThrow('error')
    Mock.mockReset()
    expect(new Mock()).toBeInstanceOf(Mock)
  })

  test('vi.fn() with mockThrow overriding original mock', async () => {
    const mock = vi.fn(() => 42)
    mock.mockThrow(new Error('error'))
    expect(() => mock()).toThrow('error')
    expect(() => mock()).toThrow('error')
    expect(() => mock()).toThrow('error')
    mock.mockReset()
    expect(mock()).toBe(42)
  })

  test('vi.fn() with mockThrow overriding another mock', async () => {
    const mock = vi.fn().mockImplementation(() => 42)
    mock.mockThrow(new Error('error'))
    expect(() => mock()).toThrow('error')
    expect(() => mock()).toThrow('error')
    expect(() => mock()).toThrow('error')
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockThrowOnce', async () => {
    const mock = vi.fn()
    mock.mockThrowOnce(new Error('error'))
    expect(() => mock()).toThrow('error')
    expect(mock()).toBe(undefined)
    expect(mock()).toBe(undefined)
    mock.mockThrowOnce(new Error('error'))
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn(class) with mockThrowOnce', async () => {
    const Mock = vi.fn(class {})
    Mock.mockThrowOnce(new Error('error'))
    expect(() => new Mock()).toThrow('error')
    expect(new Mock()).toBeInstanceOf(Mock)
    expect(new Mock()).toBeInstanceOf(Mock)
    Mock.mockThrowOnce(new Error('error'))
    Mock.mockReset()
    expect(new Mock()).toBeInstanceOf(Mock)
  })

  test('vi.fn() with mockThrowOnce overriding original mock', async () => {
    const mock = vi.fn(() => 42)
    mock.mockThrowOnce(new Error('error'))
    expect(() => mock()).toThrow('error')
    expect(mock()).toBe(42)
    expect(mock()).toBe(42)
    mock.mockReset()
    expect(mock()).toBe(42)
  })

  test('vi.fn() with mockThrowOnce overriding another mock', async () => {
    const mock = vi.fn().mockImplementation(() => 42)
    mock.mockThrowOnce(new Error('error'))
    expect(() => mock()).toThrow('error')
    expect(mock()).toBe(42)
    expect(mock()).toBe(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockResolvedValue', async () => {
    const mock = vi.fn()
    mock.mockResolvedValue(42)
    await expect(mock()).resolves.toBe(42)
    await expect(mock()).resolves.toBe(42)
    await expect(mock()).resolves.toBe(42)
    expect(mock.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 42 },
      { type: 'fulfilled', value: 42 },
      { type: 'fulfilled', value: 42 },
    ])
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockResolvedValue overriding original mock', async () => {
    const mock = vi.fn(() => Promise.resolve(42))
    mock.mockResolvedValue(100)
    await expect(mock()).resolves.toBe(100)
    await expect(mock()).resolves.toBe(100)
    await expect(mock()).resolves.toBe(100)
    expect(mock.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 100 },
      { type: 'fulfilled', value: 100 },
      { type: 'fulfilled', value: 100 },
    ])
    mock.mockReset()
    await expect(mock()).resolves.toBe(42)
  })

  test('vi.fn() with mockResolvedValue overriding another mock', async () => {
    const mock = vi.fn().mockImplementation(() => 42)
    mock.mockResolvedValue(100)
    await expect(mock()).resolves.toBe(100)
    await expect(mock()).resolves.toBe(100)
    await expect(mock()).resolves.toBe(100)
    expect(mock.mock.settledResults).toEqual([
      { type: 'fulfilled', value: 100 },
      { type: 'fulfilled', value: 100 },
      { type: 'fulfilled', value: 100 },
    ])
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockResolvedValueOnce', async () => {
    const mock = vi.fn()
    mock.mockResolvedValueOnce(42)
    await expect(mock()).resolves.toBe(42)
    expect(mock()).toBe(undefined)
    expect(mock()).toBe(undefined)
    mock.mockResolvedValueOnce(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockResolvedValueOnce overriding original mock', async () => {
    const mock = vi.fn(() => Promise.resolve(42))
    mock.mockResolvedValueOnce(100)
    await expect(mock()).resolves.toBe(100)
    await expect(mock()).resolves.toBe(42)
    await expect(mock()).resolves.toBe(42)
    mock.mockReset()
    await expect(mock()).resolves.toBe(42)
  })

  test('vi.fn() with mockResolvedValueOnce overriding another mock', async () => {
    const mock = vi.fn().mockImplementation(() => Promise.resolve(42))
    mock.mockResolvedValueOnce(100)
    await expect(mock()).resolves.toBe(100)
    await expect(mock()).resolves.toBe(42)
    await expect(mock()).resolves.toBe(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockRejectedValue', async () => {
    const mock = vi.fn()
    mock.mockRejectedValue(42)
    await expect(mock()).rejects.toBe(42)
    await expect(mock()).rejects.toBe(42)
    await expect(mock()).rejects.toBe(42)
    expect(mock.mock.settledResults).toEqual([
      { type: 'rejected', value: 42 },
      { type: 'rejected', value: 42 },
      { type: 'rejected', value: 42 },
    ])
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockRejectedValue overriding original mock', async () => {
    const mock = vi.fn(() => Promise.resolve(42))
    mock.mockRejectedValue(100)
    await expect(mock()).rejects.toBe(100)
    await expect(mock()).rejects.toBe(100)
    await expect(mock()).rejects.toBe(100)
    expect(mock.mock.settledResults).toEqual([
      { type: 'rejected', value: 100 },
      { type: 'rejected', value: 100 },
      { type: 'rejected', value: 100 },
    ])
    mock.mockReset()
    await expect(mock()).resolves.toBe(42)
  })

  test('vi.fn() with mockRejectedValue overriding another mock', async () => {
    const mock = vi.fn().mockImplementation(() => Promise.resolve(42))
    mock.mockRejectedValue(100)
    await expect(mock()).rejects.toBe(100)
    await expect(mock()).rejects.toBe(100)
    await expect(mock()).rejects.toBe(100)
    expect(mock.mock.settledResults).toEqual([
      { type: 'rejected', value: 100 },
      { type: 'rejected', value: 100 },
      { type: 'rejected', value: 100 },
    ])
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockRejectedValueOnce', async () => {
    const mock = vi.fn()
    mock.mockRejectedValueOnce(42)
    await expect(mock()).rejects.toBe(42)
    expect(mock()).toBe(undefined)
    expect(mock()).toBe(undefined)
    mock.mockRejectedValueOnce(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() with mockRejectedValueOnce overriding original mock', async () => {
    const mock = vi.fn(() => Promise.resolve(42))
    mock.mockRejectedValueOnce(100)
    await expect(mock()).rejects.toBe(100)
    await expect(mock()).resolves.toBe(42)
    await expect(mock()).resolves.toBe(42)
    mock.mockReset()
    await expect(mock()).resolves.toBe(42)
  })

  test('vi.fn() with mockRejectedValueOnce overriding another mock', async () => {
    const mock = vi.fn().mockImplementation(() => Promise.resolve(42))
    mock.mockRejectedValueOnce(100)
    await expect(mock()).rejects.toBe(100)
    await expect(mock()).resolves.toBe(42)
    await expect(mock()).resolves.toBe(42)
    mock.mockReset()
    expect(mock()).toBe(undefined)
  })

  test('vi.fn() throws an error if new is called on arrow function', ({ onTestFinished }) => {
    const log = vi.spyOn(console, 'warn')
    onTestFinished(() => log.mockRestore())
    const Mock = vi.fn(() => {})
    expect(() => new Mock()).toThrow()
    expect(log).toHaveBeenCalledWith(
      `[vitest] The vi.fn() mock did not use 'function' or 'class' in its implementation, see https://vitest.dev/api/vi#vi-spyon for examples.`,
    )
  })

  test('vi.fn() throws an error if new is not called on a class', () => {
    const Mock = vi.fn(class _Mock {})
    // @ts-expect-error value is not callable
    expect(() => Mock()).toThrow(`Class constructor _Mock cannot be invoked without 'new'`)
  })

  test('vi.fn() respects new target in a function', () => {
    let target!: unknown
    let callArgs!: unknown[]
    const Mock = vi.fn(function (this: any, ...args: unknown[]) {
      target = new.target
      callArgs = args
    })
    const _example = new Mock('test', 42)
    expect(target).toBeTypeOf('function')
    expect(callArgs).toEqual(['test', 42])
    expect(Mock.mock.calls).toEqual([['test', 42]])
  })

  test('vi.fn() respects new target in a class', () => {
    let target!: unknown
    let callArgs!: unknown[]
    const Mock = vi.fn(
      class {
        constructor(...args: any[]) {
          target = new.target
          callArgs = args
        }
      },
    )
    const _example = new Mock('test', 42)
    expect(target).toBeTypeOf('function')
    expect(callArgs).toEqual(['test', 42])
    expect(Mock.mock.calls).toEqual([['test', 42]])
  })

  test('vi.fn(class) keeps prototype methods on instances', () => {
    let methodInConstructor!: unknown
    class Dog {
      name: string
      constructor(name: string) {
        this.name = name
        methodInConstructor = this.speak
      }

      speak() {
        return `${this.name} barks!`
      }
    }

    const MockDog = vi.fn(Dog)
    const dog = new MockDog('Rex')

    expect(methodInConstructor).toBeTypeOf('function')
    expect(dog.speak()).toBe('Rex barks!')
    expect(dog).toBeInstanceOf(MockDog)
    expect(dog).toBeInstanceOf(Dog)
    expect(Object.getPrototypeOf(dog)).toBe(MockDog.prototype)
    expect(MockDog.mock.calls).toEqual([['Rex']])
    expect(MockDog.mock.instances).toEqual([dog])
  })

  test('vi.fn(class) allows overriding methods on the mock prototype', () => {
    class Dog {
      speak() {
        return 'bark'
      }

      fetch() {
        return 'ball'
      }
    }

    const MockDog = vi.fn(Dog)
    MockDog.prototype.speak = () => 'meow'

    const dog = new MockDog()
    expect(dog.speak()).toBe('meow')
    expect(dog.fetch()).toBe('ball')

    // overrides assigned after construction are visible on existing instances
    MockDog.prototype.fetch = () => 'stick'
    expect(dog.fetch()).toBe('stick')
  })

  test('vi.fn(class) tracks prototype mock calls from every instance', () => {
    class Dog {
      speak() {
        return 'bark'
      }
    }

    const MockDog = vi.fn(Dog)
    MockDog.prototype.speak = vi.fn(() => 'woof')

    const cooper = new MockDog()
    const max = new MockDog()

    expect(cooper.speak()).toBe('woof')
    expect(max.speak()).toBe('woof')

    const speak = vi.mocked(MockDog.prototype.speak)
    expect(speak).toHaveBeenCalledTimes(2)
    expect(speak.mock.contexts).toEqual([cooper, max])
    expect(speak.mock.instances).toEqual([cooper, max])
  })

  test('vi.fn(class) chains the prototype before the first construction', () => {
    class ActualClass {
      method() {
        return 42
      }
    }
    const Mock = vi.fn(ActualClass)

    expect(Object.getPrototypeOf(Mock.prototype)).toBe(ActualClass.prototype)
    expect(Object.create(Mock.prototype)).toBeInstanceOf(ActualClass)

    class Another {
      method() {
        return 0
      }
    }
    Mock.mockImplementation(Another)
    expect(Object.getPrototypeOf(Mock.prototype)).toBe(Another.prototype)

    Mock.mockReset()
    expect(Object.getPrototypeOf(Mock.prototype)).toBe(ActualClass.prototype)
  })

  test('vi.fn() prototype chain is reverted when the mock is reset', () => {
    class Actual {
      method() {
        return 42
      }
    }

    const Mock = vi.fn<any>()
    Mock.mockImplementation(Actual)
    expect(new Mock()).toBeInstanceOf(Actual)

    Mock.mockReset()
    expect(Object.getPrototypeOf(Mock.prototype)).toBe(Object.prototype)
    expect(new Mock()).not.toBeInstanceOf(Actual)
  })

  test('vi.fn() prototype chain is reverted after a once implementation is consumed', () => {
    class Actual {
      method() {
        return 42
      }
    }

    const Mock = vi.fn<any>()
    Mock.mockImplementationOnce(Actual)

    const first = new Mock()
    expect(first).toBeInstanceOf(Actual)

    const second = new Mock()
    expect(second).not.toBeInstanceOf(Actual)
    expect(Object.getPrototypeOf(Mock.prototype)).toBe(Object.prototype)
    // the prototype is shared, so the first instance loses the chain as well
    expect(first).not.toBeInstanceOf(Actual)
  })

  test('vi.fn() rejects an implementation that inherits from the mock itself', () => {
    const Mock: any = vi.fn()
    // constructing such a mock would call the implementation, whose super()
    // re-enters the mock, so it could never be constructed anyway
    expect(() => Mock.mockImplementation(class extends Mock {})).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: Cyclic __proto__ value]`,
    )
  })

  test('vi.fn() implementation can inherit from another mock', () => {
    const Mock1: any = vi.fn()
    const Mock2: any = vi.fn()
    class Impl extends Mock2 {
      method() {
        return 42
      }
    }
    Mock1.mockImplementation(Impl)

    const instance = new Mock1()
    expect(instance.method()).toBe(42)
    expect(instance).toBeInstanceOf(Mock1)
    expect(instance).toBeInstanceOf(Impl)
    expect(instance).toBeInstanceOf(Mock2)

    // super() re-enters Mock2, so both mocks track the construction
    expect(Mock1.mock.calls).toEqual([[]])
    expect(Mock2.mock.calls).toEqual([[]])
    expect(Mock1.mock.instances).toEqual([instance])
    expect(Mock2.mock.instances).toEqual([instance])
  })

  test('vi.fn(class) prototype follows the latest constructed implementation', () => {
    class First {
      first() {
        return 'first'
      }
    }
    class Second {
      second() {
        return 'second'
      }
    }

    const Mock = vi.fn<any>().mockImplementationOnce(First).mockImplementation(Second)

    const first = new Mock()
    expect(first.first()).toBe('first')
    expect(first.second).toBeUndefined()

    // `mock.prototype` is shared between instances, so constructing with
    // another implementation points all instances at the new prototype
    const second = new Mock()
    expect(second.second()).toBe('second')
    expect(first.second()).toBe('second')
    expect(first.first).toBeUndefined()
    expect(first).toBeInstanceOf(Mock)
    expect(second).toBeInstanceOf(Mock)
  })

  test('vi.fn() with mockReturnValue throws when called with new', () => {
    const Mock = vi.fn()
    Mock.mockReturnValue(42)
    expect(() => new Mock()).toThrow(
      'Cannot use `mockReturnValue` when called with `new`. Use `mockImplementation` with a `class` keyword instead.',
    )
  })

  test('vi.fn() with mockReturnValueOnce throws when called with new', () => {
    const Mock = vi.fn()
    Mock.mockReturnValueOnce(42)
    expect(() => new Mock()).toThrow(
      'Cannot use `mockReturnValueOnce` when called with `new`. Use `mockImplementation` with a `class` keyword instead.',
    )
  })

  test('vi.fn() with mockResolvedValue throws when called with new', () => {
    const Mock = vi.fn()
    Mock.mockResolvedValue(42)
    expect(() => new Mock()).toThrow(
      'Cannot use `mockResolvedValue` when called with `new`. Use `mockImplementation` with a `class` keyword instead.',
    )
  })

  test('vi.fn() with mockResolvedValueOnce throws when called with new', () => {
    const Mock = vi.fn()
    Mock.mockResolvedValueOnce(42)
    expect(() => new Mock()).toThrow(
      'Cannot use `mockResolvedValueOnce` when called with `new`. Use `mockImplementation` with a `class` keyword instead.',
    )
  })

  test('vi.fn() with mockRejectedValue throws when called with new', () => {
    const Mock = vi.fn()
    Mock.mockRejectedValue(new Error('test'))
    expect(() => new Mock()).toThrow(
      'Cannot use `mockRejectedValue` when called with `new`. Use `mockImplementation` with a `class` keyword instead.',
    )
  })

  test('vi.fn() with mockRejectedValueOnce throws when called with new', () => {
    const Mock = vi.fn()
    Mock.mockRejectedValueOnce(new Error('test'))
    expect(() => new Mock()).toThrow(
      'Cannot use `mockRejectedValueOnce` when called with `new`. Use `mockImplementation` with a `class` keyword instead.',
    )
  })
})

function assertStateEmpty(state: MockContext<any>) {
  expect(state.calls).toHaveLength(0)
  expect(state.results).toHaveLength(0)
  expect(state.settledResults).toHaveLength(0)
  expect(state.contexts).toHaveLength(0)
  expect(state.instances).toHaveLength(0)
  expect(state.lastCall).toBe(undefined)
  expect(state.invocationCallOrder).toEqual([])
}
