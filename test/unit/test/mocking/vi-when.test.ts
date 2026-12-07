import { afterEach, describe, expect, test, vi } from 'vitest'
import * as a from '../../src/mockedA'

vi.mock('../../src/mockedA')

type Fn = (a: string, b: number) => number

describe('vi.when()', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('matching and actions', () => {
    test('returns provided value when arguments match', () => {
      const spy = vi.fn<Fn>()

      const w = vi.when(spy).calledWith('a', 0).thenReturn(97).calledWith('b', 1).thenReturn(99)

      expect(w).not.toHaveBeenExhausted()

      expect(spy('a', 0)).toBe(97)

      expect(spy).toHaveBeenLastCalledWith('a', 0)
      expect(spy).toHaveLastReturnedWith(97)

      expect(w).not.toHaveBeenExhausted()

      expect(spy('b', 1)).toBe(99)

      expect(spy).toHaveBeenLastCalledWith('b', 1)
      expect(spy).toHaveLastReturnedWith(99)

      expect(spy).toHaveBeenCalledTimes(2)

      expect(w).toHaveBeenExhausted()
    })

    test('returns provided value when arguments match using asymmetric matchers', () => {
      const spy = vi.fn<Fn>(() => Number.NaN)

      const w = vi
        .when(spy)
        .calledWith(expect.stringContaining('--'), expect.any(Number))
        .thenReturn(0)

      expect(w).not.toHaveBeenExhausted()

      expect(spy('a--z', Number.NEGATIVE_INFINITY)).toBe(0)
      expect(spy('z--a', Number.POSITIVE_INFINITY)).toBe(0)

      expect(w).toHaveBeenExhausted()

      expect(spy('a__z', Number.NEGATIVE_INFINITY)).toBe(Number.NaN)
      expect(spy('z__a', Number.NEGATIVE_INFINITY)).toBe(Number.NaN)
    })

    test('throws when using `thenThrow`', () => {
      const spy = vi.fn<Fn>()

      const error = new TypeError('Expected second argument > 0')

      const w = vi.when(spy).calledWith('a', 0).thenThrow(error)

      expect(w).not.toHaveBeenExhausted()

      expect(() => spy('a', 0)).toThrow(error)

      expect(spy).toHaveBeenLastCalledWith('a', 0)

      expect(spy).toHaveBeenCalledOnce()

      expect(w).toHaveBeenExhausted()
    })

    test('resolves a promise when using `thenResolve`', async () => {
      const spy = vi.fn<Fn>()

      const w = vi.when(spy).calledWith('a', 0).thenResolve(97)

      expect(w).not.toHaveBeenExhausted()

      await expect(spy('a', 0)).resolves.toBe(97)

      expect(spy).toHaveBeenLastCalledWith('a', 0)
      expect(spy).toHaveLastResolvedWith(97)

      expect(spy).toHaveBeenCalledOnce()

      expect(w).toHaveBeenExhausted()
    })

    test('resolves with an unwrapped value for an async function', async () => {
      const spy = vi.fn<(a: string, b: number) => Promise<number>>()

      const w = vi.when(spy).calledWith('a', 0).thenResolve(97).thenResolveOnce(98)

      expect(w).not.toHaveBeenExhausted()

      await expect(spy('a', 0)).resolves.toBe(98)
      await expect(spy('a', 0)).resolves.toBe(97)

      expect(spy).toHaveBeenCalledTimes(2)

      expect(w).toHaveBeenExhausted()
    })

    test('rejects a promise when using `thenReject`', async () => {
      const spy = vi.fn<Fn>()

      const error = new TypeError('Expected second argument > 0')

      const w = vi.when(spy).calledWith('a', 0).thenReject(error)

      expect(w).not.toHaveBeenExhausted()

      await expect(spy('a', 0)).rejects.toThrow(error)

      expect(spy).toHaveBeenLastCalledWith('a', 0)

      expect(spy).toHaveBeenCalledOnce()

      expect(w).toHaveBeenExhausted()
    })
  })

  describe('behavior resolution', () => {
    test('returns the provided value as described by the `times` option', async () => {
      const spy = vi.fn<Fn>()

      const throwError = new TypeError('[throw] Expected second argument > 0')
      const rejectError = new TypeError('[reject] Expected second argument > 0')

      const times = 2

      const w = vi
        .when(spy)
        .calledWith('a', 0)
        .thenReturn(97)
        .calledWith('a', 0)
        .thenReturn(98, { times })
        .calledWith('a', 0)
        .thenThrow(throwError, { times })
        .calledWith('a', 0)
        .thenResolve(99, { times })
        .calledWith('a', 0)
        .thenReject(rejectError, { times })

      expect(w).not.toHaveBeenExhausted()

      for (let i = 0; i < times; i += 1) {
        await expect(spy('a', 0)).rejects.toThrow(rejectError)
        expect(w).not.toHaveBeenExhausted()
      }

      expect(spy).toHaveBeenCalledTimes(times)

      for (let i = 0; i < times; i += 1) {
        await expect(spy('a', 0)).resolves.toBe(99)
        expect(w).not.toHaveBeenExhausted()
      }

      expect(spy).toHaveBeenCalledTimes(times * 2)

      for (let i = 0; i < times; i += 1) {
        expect(() => spy('a', 0)).toThrow(throwError)
        expect(w).not.toHaveBeenExhausted()
      }

      expect(spy).toHaveBeenCalledTimes(times * 3)

      for (let i = 0; i < times; i += 1) {
        expect(spy('a', 0)).toBe(98)
        expect(w).not.toHaveBeenExhausted()
      }

      expect(spy).toHaveBeenCalledTimes(times * 4)

      expect(spy('a', 0)).toBe(97)
      expect(w).toHaveBeenExhausted()

      expect(spy).toHaveBeenCalledTimes(times * 4 + 1)
    })

    test('multiple behaviors can be chained on a single `calledWith` call', () => {
      const spy = vi.fn<Fn>()

      const w = vi.when(spy).calledWith('a', 0).thenReturn(97).thenReturn(98, { times: 2 })

      expect(w).not.toHaveBeenExhausted()

      expect(spy('a', 0)).toBe(98)
      expect(w).not.toHaveBeenExhausted()

      expect(spy('a', 0)).toBe(98)
      expect(w).not.toHaveBeenExhausted()

      expect(spy('a', 0)).toBe(97)
      expect(w).toHaveBeenExhausted()

      expect(spy).toHaveBeenCalledTimes(3)
    })

    test('groups behaviors with equivalent asymmetric matchers', () => {
      const spy = vi.fn<Fn>()

      const w = vi
        .when(spy)
        .calledWith(expect.stringContaining('--'), expect.any(Number))
        .thenReturn(0)
        .calledWith(expect.stringContaining('--'), expect.any(Number))
        .thenReturnOnce(1)

      expect(w).not.toHaveBeenExhausted()

      expect(spy('a--z', 0)).toBe(1)
      expect(w).not.toHaveBeenExhausted()

      expect(spy('a--z', 1)).toBe(0)
      expect(w).toHaveBeenExhausted()
    })

    test('`*Once` actions are syntactic sugar for `times: 1`', async () => {
      const spy = vi.fn<Fn>()

      const throwError = new TypeError('[throw] Expected second argument > 0')
      const rejectError = new TypeError('[reject] Expected second argument > 0')

      const w = vi
        .when(spy)
        .calledWith('a', 0)
        .thenReturn(97)
        .thenReturnOnce(98)
        .thenThrowOnce(throwError)
        .thenResolveOnce(99)
        .thenRejectOnce(rejectError)

      expect(w).not.toHaveBeenExhausted()

      await expect(spy('a', 0)).rejects.toThrow(rejectError)
      expect(w).not.toHaveBeenExhausted()

      await expect(spy('a', 0)).resolves.toBe(99)
      expect(w).not.toHaveBeenExhausted()

      expect(() => spy('a', 0)).toThrow(throwError)
      expect(w).not.toHaveBeenExhausted()

      expect(spy('a', 0)).toBe(98)
      expect(w).not.toHaveBeenExhausted()

      expect(spy('a', 0)).toBe(97)
      expect(w).toHaveBeenExhausted()

      expect(spy).toHaveBeenCalledTimes(5)
    })

    test('resolves actions in reverse registration order', () => {
      const spy = vi.fn<Fn>()

      const w = vi.when(spy).calledWith('a', 0).thenReturn(97).thenReturnOnce(98).thenReturn(99)

      expect(spy('a', 0)).toBe(99)
      expect(spy('a', 0)).toBe(99)
      expect(spy('a', 0)).toBe(99)

      expect(w).not.toHaveBeenExhausted()
    })
  })

  describe('non-matching behavior', () => {
    test.each([
      { name: 'by default', options: undefined },
      { name: 'with explicit passthrough', options: { onUnmatched: 'passthrough' as const } },
    ])('falls through to the original implementation $name', ({ options }) => {
      const spy = vi.fn<Fn>((a, b) => b * a.charCodeAt(0))

      const w = vi.when(spy, options).calledWith('a', 0).thenReturn(97)

      expect(w).not.toHaveBeenExhausted()

      expect(spy('b', 1)).toBe(98)

      expect(spy).toHaveBeenCalledExactlyOnceWith('b', 1)
      expect(spy).toHaveLastReturnedWith(98)
      expect(w).not.toHaveBeenExhausted()

      expect(spy('a', 0)).toBe(97)
      expect(w).toHaveBeenExhausted()
    })

    test('throws when `onUnmatched` is set to "throw"', () => {
      const spy = vi.fn<Fn>()

      vi.when(spy, { onUnmatched: 'throw' }).calledWith('a', 0).thenReturn(97)

      expect(spy('a', 0)).toBe(97)
      expect(() => spy('b', 1)).toThrowErrorMatchingInlineSnapshot(
        `[Error: vi.when: no behavior defined when called with ["b", 1]]`,
      )
    })

    test('uses the result of a custom `onUnmatched` implementation', () => {
      const once = () => 'once'

      const spy = vi
        .fn((_arg: string): string | undefined => 'default')
        .mockImplementationOnce(once)

      const fallback = vi
        .fn((_arg: string): string | undefined => 'fallback')
        .mockReturnValueOnce(undefined)

      vi.when(spy, { onUnmatched: fallback }).calledWith('a').thenReturn('conditional')

      expect(spy('a')).toBe('conditional')
      expect(fallback).not.toHaveBeenCalled()

      expect(spy('b')).toBeUndefined()
      expect(spy('c')).toBe('fallback')

      expect(fallback.mock.calls).toEqual([['b'], ['c']])
      expect(spy.getMockImplementation()).toBe(once)
    })

    test('preserves "this" when calling a custom onUnmatched implementation', () => {
      const obj = {
        value: 'original',
        fn(arg: string) {
          return `${this.value}:${arg}`
        },
      }

      const spy = vi.spyOn(obj, 'fn')

      vi.when(spy, {
        onUnmatched(this: typeof obj, arg) {
          return `${this.value}:fallback:${arg}`
        },
      })
        .calledWith('a')
        .thenReturn('conditional')

      expect(obj.fn('a')).toBe('conditional')
      expect(obj.fn('b')).toBe('original:fallback:b')
    })
  })

  describe('multiple chains', () => {
    test('resolves chains in reverse registration order', () => {
      const spy = vi.fn((_arg: string) => 'default')

      const older = vi
        .when(spy)
        .calledWith('shared')
        .thenReturn('older')
        .calledWith('older only')
        .thenReturnOnce('older')

      const newer = vi.when(spy).calledWith('shared').thenReturn('newer')

      expect(spy('shared')).toBe('newer')
      expect(newer).toHaveBeenExhausted()
      expect(older).not.toHaveBeenExhausted()

      expect(spy('older only')).toBe('older')
      expect(spy('older only')).toBe('default')
      expect(spy('neither')).toBe('default')

      expect(older).not.toHaveBeenExhausted()
    })

    test('falls through to older behaviors when newer ones are exhausted', () => {
      const spy = vi.fn((_arg: string) => 'default')

      const older = vi.when(spy).calledWith('a').thenReturnOnce('older')
      const newer = vi.when(spy).calledWith('a').thenReturnOnce('newer')

      expect(spy('a')).toBe('newer')
      expect(newer).toHaveBeenExhausted()
      expect(older).not.toHaveBeenExhausted()

      expect(spy('a')).toBe('older')
      expect(older).toHaveBeenExhausted()

      expect(spy('a')).toBe('default')
    })

    test('calls a custom `onUnmatched` before falling through to older chains', () => {
      const spy = vi.fn((_arg: string) => 'default')
      const fallback = vi.fn((_arg: string) => 'fallback')

      const older = vi.when(spy).calledWith('a').thenReturn('older')

      vi.when(spy, { onUnmatched: fallback }).calledWith('b').thenReturn('newer')

      expect(spy('b')).toBe('newer')
      expect(fallback).not.toHaveBeenCalled()

      expect(spy('a')).toBe('fallback')
      expect(fallback).toHaveBeenCalledExactlyOnceWith('a')
      expect(older).not.toHaveBeenExhausted()
    })

    test('throws before falling through to older chains when `onUnmatched` is set to "throw"', () => {
      const spy = vi.fn((_arg: string) => 'default')

      const older = vi.when(spy).calledWith('a').thenReturn('older')

      vi.when(spy, { onUnmatched: 'throw' }).calledWith('b').thenReturn('newer')

      expect(spy('b')).toBe('newer')

      expect(() => spy('a')).toThrow('vi.when: no behavior defined when called with ["a"]')

      expect(older).not.toHaveBeenExhausted()
    })
  })

  describe('mock interaction', () => {
    test('matching behaviors do not consume queued implementations', () => {
      const spy = vi
        .fn((_arg: string): string | undefined => 'default')
        .mockReturnValueOnce('once-1')
        .mockReturnValueOnce('once-2')

      const w = vi.when(spy).calledWith('match').thenReturn(undefined)

      expect(spy('match')).toBeUndefined()
      expect(w).toHaveBeenExhausted()

      expect(spy('miss')).toBe('once-1')
      expect(spy('match')).toBeUndefined()
      expect(spy('miss')).toBe('once-2')
      expect(spy('miss')).toBe('default')

      expect(spy.mock.calls).toEqual([['match'], ['miss'], ['match'], ['miss'], ['miss']])
      expect(spy.mock.results).toEqual([
        {
          type: 'return',
          value: undefined,
        },
        {
          type: 'return',
          value: 'once-1',
        },
        {
          type: 'return',
          value: undefined,
        },
        {
          type: 'return',
          value: 'once-2',
        },
        {
          type: 'return',
          value: 'default',
        },
      ])
    })

    test('allows changing the mock implementation after registering behaviors', () => {
      const original = (_arg: string) => 'original'
      const updated = (_arg: string) => 'updated'

      const spy = vi.fn(original)

      vi.when(spy).calledWith('a').thenReturn('conditional')

      expect(spy.getMockImplementation()).toBe(original)

      expect(spy('a')).toBe('conditional')
      expect(spy('b')).toBe('original')

      expect(spy.getMockImplementation()).toBe(original)

      spy.mockImplementation(updated)

      expect(spy.getMockImplementation()).toBe(updated)

      expect(spy('a')).toBe('conditional')
      expect(spy('b')).toBe('updated')

      spy.mockReturnValueOnce('once')

      expect(spy('a')).toBe('conditional')
      expect(spy('b')).toBe('once')
      expect(spy('b')).toBe('updated')

      expect(spy.getMockImplementation()).toBe(updated)
    })

    test('removes conditional behaviors when resetting the mock', () => {
      const spy = vi.fn((_arg: string) => 'original')

      vi.when(spy).calledWith('a').thenReturn('conditional')

      expect(spy('a')).toBe('conditional')

      spy.mockReset()

      expect(spy('a')).toBe('original')
    })

    test('preserves conditional behaviors when clearing the mock', () => {
      const spy = vi.fn((_arg: string) => 'original')

      const w = vi.when(spy).calledWith('a').thenReturn('conditional', { times: 2 })

      expect(spy('a')).toBe('conditional')
      expect(w).not.toHaveBeenExhausted()

      spy.mockClear()

      expect(spy).not.toHaveBeenCalled()

      expect(spy('a')).toBe('conditional')
      expect(w).toHaveBeenExhausted()

      expect(spy('a')).toBe('original')
    })

    test('removes conditional behaviors when resetting all mocks', () => {
      const spy = vi.fn<(_arg: string) => string>()

      vi.when(spy).calledWith('a').thenReturn('conditional')

      vi.resetAllMocks()

      expect(spy('a')).toBeUndefined()
    })

    test('preserves conditional behaviors within `withImplementation`', () => {
      const spy = vi.fn((_arg: string) => 'default').mockReturnValueOnce('once')

      vi.when(spy).calledWith('a').thenReturn('conditional')

      spy.withImplementation(
        () => 'temporary',
        () => {
          expect(spy('a')).toBe('conditional')
          expect(spy('b')).toBe('temporary')
        },
      )

      expect(spy('a')).toBe('conditional')
      expect(spy('b')).toBe('once')
      expect(spy('b')).toBe('default')
    })
  })

  describe.runIf(Symbol.dispose)('disposal', () => {
    test('removes conditional behaviors without resetting the spy', () => {
      const implementation: Fn = (a, b) => b * a.charCodeAt(0)
      const obj = { fn: implementation }

      const firstSpy = vi.fn(implementation)
      const secondSpy = vi.fn<Fn>()
      const objSpy = vi.spyOn(obj, 'fn')

      {
        using _first = vi.when(firstSpy).calledWith('a', 0).thenReturn(97)
        using _second = vi.when(secondSpy).calledWith('a', 0).thenReturn(97)
        using _obj = vi.when(objSpy).calledWith('a', 0).thenReturn(97)

        expect(firstSpy('a', 0)).toBe(97)
        expect(secondSpy('a', 0)).toBe(97)
        expect(obj.fn('a', 0)).toBe(97)
      }

      expect(firstSpy('a', 0)).toBe(0)
      expect(firstSpy.getMockImplementation()).toBe(implementation)

      expect(secondSpy('a', 0)).toBeUndefined()
      expect(secondSpy.getMockImplementation()).toBeUndefined()

      expect(obj.fn).toBe(objSpy)
      expect(obj.fn('a', 0)).toBe(0)
      expect(objSpy.getMockImplementation()).toBeUndefined()
    })

    test('supports disposing chains out of order', () => {
      const spy = vi.fn((_arg: string) => 'default')

      const older = vi
        .when(spy)
        .calledWith('shared')
        .thenReturn('older')
        .calledWith('older only')
        .thenReturn('older')
      const newer = vi.when(spy).calledWith('shared').thenReturn('newer')

      expect(spy('shared')).toBe('newer')
      expect(spy('older only')).toBe('older')

      older[Symbol.dispose]()

      expect(spy('shared')).toBe('newer')
      expect(spy('older only')).toBe('default')

      newer[Symbol.dispose]()

      expect(spy('shared')).toBe('default')
      expect(spy('older only')).toBe('default')
    })

    test('preserves the current mock configuration after disposal', () => {
      const spy = vi
        .fn((_arg: string) => 'original')
        .mockReturnValueOnce('once-1')
        .mockReturnValueOnce('once-2')

      {
        using _w = vi.when(spy).calledWith('a').thenReturn('conditional')

        spy.mockReturnValue('updated')

        expect(spy('a')).toBe('conditional')
        expect(spy('b')).toBe('once-1')
      }

      expect(spy('a')).toBe('once-2')
      expect(spy('a')).toBe('updated')
    })

    test('falls back to older chains when disposing nested chains', () => {
      const spy = vi.fn((_arg: string) => 'default')

      {
        using _older = vi.when(spy).calledWith('a').thenReturn('older')

        expect(spy('a')).toBe('older')

        {
          using _newer = vi.when(spy).calledWith('a').thenReturn('newer')

          expect(spy('a')).toBe('newer')
        }

        expect(spy('a')).toBe('older')
      }

      expect(spy('a')).toBe('default')
    })

    test('disposing a reset chain does not affect newer chains', () => {
      const spy = vi.fn((_arg: string) => 'default')

      const older = vi.when(spy).calledWith('a').thenReturn('older')

      expect(spy('a')).toBe('older')

      spy.mockReset()

      expect(spy('a')).toBe('default')

      const newer = vi.when(spy).calledWith('a').thenReturn('newer')

      older[Symbol.dispose]()

      expect(spy('a')).toBe('newer')

      newer[Symbol.dispose]()

      expect(spy('a')).toBe('default')
    })
  })

  describe('module mocks and spies', () => {
    test('works with vi.mock()', () => {
      expect(a.mockedA()).toBeUndefined()

      const w = vi.when(a.mockedA).calledWith().thenReturnOnce('B')

      expect(w).not.toHaveBeenExhausted()

      expect(a.mockedA()).toBe('B')
      expect(w).toHaveBeenExhausted()

      expect(a.mockedA()).toBeUndefined()
    })

    test('falls through to the original implementation of a `vi.spyOn()` preserving `this`', () => {
      const obj = {
        value: 'original',
        fn(arg: string) {
          return `${this.value}:${arg}`
        },
      }

      const spy = vi.spyOn(obj, 'fn')

      vi.when(spy).calledWith('a').thenReturn('conditional')

      expect(spy.getMockImplementation()).toBeUndefined()

      expect(obj.fn('a')).toBe('conditional')
      expect(obj.fn('b')).toBe('original:b')

      expect(spy.mock.calls).toEqual([['a'], ['b']])
      expect(spy.getMockImplementation()).toBeUndefined()
    })

    test('falls through to the mocked implementation of a `vi.spyOn()`', () => {
      const obj = {
        fn(arg: string) {
          return `original:${arg}`
        },
      }

      const implementation = (arg: string) => `mocked:${arg}`
      const spy = vi.spyOn(obj, 'fn').mockImplementation(implementation)

      vi.when(spy).calledWith('a').thenReturn('conditional')

      expect(spy.getMockImplementation()).toBe(implementation)

      expect(obj.fn('a')).toBe('conditional')
      expect(obj.fn('b')).toBe('mocked:b')

      expect(spy.mock.calls).toEqual([['a'], ['b']])
      expect(spy.getMockImplementation()).toBe(implementation)
    })

    test('works with spies on global objects', () => {
      const spy = vi.spyOn(Math, 'abs')

      const w = vi.when(spy).calledWith(-10).thenReturn(100)

      expect(w).not.toHaveBeenExhausted()

      expect(Math.abs(-10)).toBe(100)
      expect(w).toHaveBeenExhausted()

      expect(Math.abs(-20)).toBe(20)
    })

    test('applies conditional behaviors registered on an automocked class prototype', () => {
      const { Example } = vi.mockObject({
        Example: class {
          method(arg: string) {
            return `original:${arg}`
          }
        },
      })

      const first = new Example()
      const second = new Example()

      const w = vi.when(Example.prototype.method).calledWith('a').thenReturn('conditional')

      expect(w).not.toHaveBeenExhausted()

      expect(first.method('a')).toBe('conditional')
      expect(second.method('a')).toBe('conditional')

      expect(first.method('b')).toBeUndefined()
      expect(second.method('b')).toBeUndefined()

      expect(w).toHaveBeenExhausted()

      vi.mocked(Example.prototype.method).mockReturnValue('default').mockReturnValueOnce('once')

      expect(first.method('a')).toBe('conditional')
      expect(second.method('b')).toBe('once')
      expect(first.method('b')).toBe('default')
    })

    test('respects implementation precedence on automocked class instances', () => {
      const { Example } = vi.mockObject({
        Example: class {
          method(arg: string) {
            return `original:${arg}`
          }
        },
      })

      const first = new Example()
      const second = new Example()

      const w = vi
        .when(Example.prototype.method)
        .calledWith('a')
        .thenReturn('prototype conditional')
        .calledWith('b')
        .thenReturn('prototype only', { times: 2 })

      vi.mocked(Example.prototype.method).mockReturnValue('prototype default')

      vi.when(first.method).calledWith('a').thenReturn('instance conditional')

      vi.mocked(first.method).mockReturnValueOnce('instance once')

      expect(first.method('a')).toBe('instance conditional')
      expect(second.method('a')).toBe('prototype conditional')

      expect(first.method('b')).toBe('instance once')
      expect(first.method('b')).toBe('prototype only')
      expect(first.method('c')).toBe('prototype default')

      vi.mocked(first.method).mockReturnValue('instance default')

      expect(first.method('a')).toBe('instance conditional')
      expect(first.method('b')).toBe('instance default')

      expect(w).not.toHaveBeenExhausted()

      expect(second.method('b')).toBe('prototype only')
      expect(w).toHaveBeenExhausted()

      expect(second.method('b')).toBe('prototype default')
    })
  })

  describe('diagnostics', () => {
    test('multiple `calledWith` stacks', () => {
      const spy = vi.fn<Fn>()

      const w = vi
        .when(spy)
        .calledWith('a', 0)
        .thenReturn(97)
        .thenReturnOnce(97)
        .calledWith('b', 1)
        .thenReturn(99)

      let d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`
        "calledWith("a", 0)
          ✗ thenReturn(97)                never called
          ✗ thenReturn(97, { times: 1 })  1 remaining (out of 1)

        calledWith("b", 1)
          ✗ thenReturn(99)  never called"
      `)

      expect(w).not.toHaveBeenExhausted()
      expect(() => expect(w).toHaveBeenExhausted()).toThrowErrorMatchingInlineSnapshot(`
        [AssertionError: expected all behaviors to have been exhausted, but some remain:

          calledWith("a", 0)
            ✗ thenReturn(97)                never called
            ✗ thenReturn(97, { times: 1 })  1 remaining (out of 1)

          calledWith("b", 1)
            ✗ thenReturn(99)  never called]
      `)

      spy('a', 0)

      d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`
        "calledWith("a", 0)
          ✗ thenReturn(97)                never called
          ✓ thenReturn(97, { times: 1 })  exhausted (1 of 1)

        calledWith("b", 1)
          ✗ thenReturn(99)  never called"
      `)

      expect(w).not.toHaveBeenExhausted()
      expect(() => expect(w).toHaveBeenExhausted()).toThrowErrorMatchingInlineSnapshot(`
        [AssertionError: expected all behaviors to have been exhausted, but some remain:

          calledWith("a", 0)
            ✗ thenReturn(97)                never called
            ✓ thenReturn(97, { times: 1 })  exhausted (1 of 1)

          calledWith("b", 1)
            ✗ thenReturn(99)  never called]
      `)

      spy('a', 0)

      d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`
        "calledWith("b", 1)
          ✗ thenReturn(99)  never called"
      `)

      expect(w).not.toHaveBeenExhausted()
      expect(() => expect(w).toHaveBeenExhausted()).toThrowErrorMatchingInlineSnapshot(`
        [AssertionError: expected all behaviors to have been exhausted, but some remain:

          calledWith("b", 1)
            ✗ thenReturn(99)  never called]
      `)

      spy('b', 1)

      d = w._getDiagnostics()

      expect(d.isExhausted).toBe(true)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`""`)

      expect(() => expect(w).not.toHaveBeenExhausted()).toThrowErrorMatchingInlineSnapshot(`
        [AssertionError: expected at least one behavior to remain un-exhausted, but all were]
      `)
      expect(w).toHaveBeenExhausted()
    })

    test('points out unreachable actions', () => {
      const spy = vi.fn<Fn>()

      const w = vi.when(spy).calledWith('a', 0).thenReturn(97).thenReturn(98)

      let d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`
        "calledWith("a", 0)
          ✗ thenReturn(97)  never called  → unreachable action
          ✗ thenReturn(98)  never called"
      `)

      spy('a', 0)

      d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`
        "calledWith("a", 0)
          ✗ thenReturn(97)  never called  → unreachable action
          ✓ thenReturn(98)  exhausted"
      `)
    })

    test('prints different return methods correctly', () => {
      const spy = vi.fn<Fn>()

      const error = new TypeError('Expected second argument > 0')

      const w = vi
        .when(spy)
        .calledWith('a', 0)
        .thenReturn(97, { times: 2 })
        .thenThrow(error, { times: 2 })
        .thenResolve(97, { times: 2 })
        .thenReject(error, { times: 2 })

      const d = w._getDiagnostics()

      expect(d.pendingBehaviors).toMatchInlineSnapshot(`
        "calledWith("a", 0)
          ✗ thenReturn(97, { times: 2 })                                         2 remaining (out of 2)
          ✗ thenThrow([TypeError: Expected second argument > 0], { times: 2 })   2 remaining (out of 2)
          ✗ thenResolve(97, { times: 2 })                                        2 remaining (out of 2)
          ✗ thenReject([TypeError: Expected second argument > 0], { times: 2 })  2 remaining (out of 2)"
      `)
    })

    test('formats asymmetric matchers correctly', () => {
      const spy = vi.fn<Fn>()

      const w = vi
        .when(spy)
        .calledWith(expect.stringContaining('--'), expect.any(Number))
        .thenReturn(0)

      const d = w._getDiagnostics()

      expect(d.pendingBehaviors).toMatchInlineSnapshot(`
        "calledWith(StringContaining "--", Any<Number>)
          ✗ thenReturn(0)  never called"
      `)
    })

    test('is not exhausted when no behaviors are registered', () => {
      const spy = vi.fn<Fn>()

      const w = vi.when(spy)

      const d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toBe('')

      expect(w).not.toHaveBeenExhausted()
    })

    test('is not exhausted when a behavior with no actions is registered', () => {
      const spy = vi.fn<Fn>()

      const w = vi.when(spy).calledWith('a', 0)

      let d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`"calledWith("a", 0)  → no actions"`)

      expect(w).not.toHaveBeenExhausted()

      spy('a', 0)

      d = w._getDiagnostics()

      expect(d.isExhausted).toBe(false)
      expect(d.pendingBehaviors).toMatchInlineSnapshot(`"calledWith("a", 0)  → no actions"`)

      expect(w).not.toHaveBeenExhausted()
    })
  })

  describe('validation', () => {
    test('throws when not used with a mock', () => {
      expect(() => {
        vi.when(() => {})
      }).toThrowErrorMatchingInlineSnapshot(
        `[TypeError: vi.when: the argument must be a mock function created with \`vi.fn()\` or \`vi.spyOn()\`]`,
      )
    })

    test.each([0, -1])('throws when the `times` option is %i', (times) => {
      expect(() => {
        vi.when(vi.fn()).calledWith(0).thenReturn(0, { times })
      }).toThrowErrorMatchingInlineSnapshot(
        `[RangeError: vi.when: \`times\` option must be greater than 0]`,
      )
    })
  })
})

describe('vi.isWhenChain()', () => {
  test('returns true on objects returned by `vi.when()`', () => {
    expect(vi.isWhenChain(vi.when(vi.fn()))).toBe(true)
    expect(vi.isWhenChain(vi.when(vi.fn()).calledWith())).toBe(true)
    expect(vi.isWhenChain(vi.when(vi.fn()).calledWith().thenReturn(undefined))).toBe(true)
  })

  test('returns false on other objects', () => {
    expect(vi.isWhenChain(vi.fn())).toBe(false)
    expect(vi.isWhenChain(() => {})).toBe(false)
    expect(vi.isWhenChain(Object.create(null))).toBe(false)
  })
})
