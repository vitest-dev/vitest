import vm from 'node:vm'
import { encodeStructured, parseStructured, stringifyStructured } from '@vitest/utils/serialize'
import { describe, expect, test } from 'vitest'

function roundTrip(value: unknown) {
  const text = stringifyStructured(value)
  return { text, value: parseStructured(text) }
}

describe('encodeStructured', () => {
  test('is the JSON value stringifyStructured writes', () => {
    const shared = { x: 1 }
    const value = { a: shared, b: shared, big: 1n }
    expect(encodeStructured(value)).toMatchInlineSnapshot(`
      [
        {
          "a": {
            "x": 1,
          },
          "b": 0,
          "big": 0,
        },
        [
          0,
          1,
          "",
          1,
          1,
          "a",
        ],
        [
          1,
          "b",
          2,
          1,
          "big",
          "1",
        ],
        [],
      ]
    `)
    expect(JSON.stringify(encodeStructured(value))).toBe(stringifyStructured(value))
  })

  test('plain JSON is written as is', () => {
    const value = { a: [1, 'x', null, true], b: { c: {} } }
    expect(encodeStructured(value)[0]).toBe(value)
  })

  test('no tree', () => {
    expect(encodeStructured(undefined)).toEqual([])
    expect(encodeStructured(() => {})).toEqual([])
    expect(parseStructured(stringifyStructured(undefined))).toBe(undefined)
  })
})

describe('stringifyStructured', () => {
  test('tree is plain JSON', () => {
    const value = { a: [1, 'x', null, true], b: { c: {} } }
    const result = roundTrip(value)
    expect(result.text).toMatchInlineSnapshot(`"[{"a":[1,"x",null,true],"b":{"c":{}}}]"`)
    expect(result.value).toEqual(value)
  })

  test('root values', () => {
    expect(roundTrip(1)).toMatchInlineSnapshot(`
      {
        "text": "[1]",
        "value": 1,
      }
    `)
    expect(roundTrip('x').value).toBe('x')
    expect(roundTrip(null).value).toBe(null)
    expect(roundTrip(undefined)).toMatchInlineSnapshot(`
      {
        "text": "[]",
        "value": undefined,
      }
    `)
    expect(roundTrip(Number.NaN).value).toBe(Number.NaN)
    expect(roundTrip(10n).value).toBe(10n)
    expect(roundTrip(new Date(0)).value).toEqual(new Date(0))
  })

  test('cycles', () => {
    const file: any = { name: 'file', tasks: [] }
    file.file = file
    const test1: any = { name: 'test', file, suite: file }
    file.tasks.push(test1)
    const decoded: any = roundTrip(file).value
    expect(decoded.file).toBe(decoded)
    expect(decoded.tasks[0].file).toBe(decoded)
    expect(decoded.tasks[0].suite).toBe(decoded)
  })

  test('shared references', () => {
    const shared = { x: 1 }
    const decoded: any = roundTrip([shared, { nested: [shared] }, shared]).value
    expect(decoded[1].nested[0]).toBe(decoded[0])
    expect(decoded[2]).toBe(decoded[0])
  })

  test('primitives that JSON loses', () => {
    const value = {
      array: [Number.NaN, Infinity, -Infinity, -0, 2n ** 64n],
    }
    const decoded = roundTrip(value).value
    expect(decoded).toEqual(value)
    expect(Object.is(decoded.array[3], -0)).toBe(true)
    expect(decoded.array[4]).toBe(2n ** 64n)
  })

  test('undefined follows JSON.stringify', () => {
    const decoded = roundTrip({
      a: undefined,
      b: [undefined],
      c: new Map([['x', undefined]]),
    }).value
    expect(decoded).toMatchInlineSnapshot(`
      {
        "b": [
          null,
        ],
        "c": Map {
          "x" => null,
        },
      }
    `)
  })

  test('keepUndefined keeps undefined', () => {
    const value = { a: undefined, b: [undefined], c: new Map([['x', undefined]]) }
    expect(parseStructured(stringifyStructured(value, { keepUndefined: true }))).toStrictEqual(
      value,
    )
  })

  test('builtins', () => {
    const shared = { x: 1 }
    const set = new Set<unknown>([1, shared])
    set.add(set)
    const map = new Map<unknown, unknown>([[shared, set]])
    const value = { date: new Date(0), invalid: new Date(Number.NaN), regexp: /a\/b/gi, set, map }
    const decoded: any = roundTrip(value).value
    expect(decoded).toEqual(value)
    expect(decoded.invalid.getTime()).toBe(Number.NaN)
    expect(decoded.set.has(decoded.set)).toBe(true)
    expect(decoded.map.get([...decoded.set][1])).toBe(decoded.set)
  })

  test('shared and cyclic Date and RegExp', () => {
    const date = new Date(0)
    const regexp = /a/g
    const value: any = { date, regexp, again: { date, regexp }, list: [date] }
    value.again.self = value.again
    const decoded: any = roundTrip(value).value
    expect(decoded.date).toEqual(date)
    expect(decoded.regexp).toEqual(regexp)
    expect(decoded.again.date).toBe(decoded.date)
    expect(decoded.again.regexp).toBe(decoded.regexp)
    expect(decoded.list[0]).toBe(decoded.date)
    expect(decoded.again.self).toBe(decoded.again)
  })

  test('Error', () => {
    const cause = new TypeError('cause')
    const error = Object.assign(new Error('boom', { cause }), { code: 'E_BOOM' })
    error.stack = 'stack'
    cause.stack = 'cause stack'
    const custom = new (class CustomError extends Error {
      override name = 'CustomError'
    })('custom')
    custom.stack = 'custom stack'
    const decoded: any = roundTrip({ error, again: error, custom }).value
    expect(decoded.error).toBeInstanceOf(Error)
    expect(decoded.again).toBe(decoded.error)
    expect(decoded.error.message).toBe('boom')
    expect(decoded.error.stack).toBe('stack')
    expect(decoded.error.code).toBe('E_BOOM')
    expect(Object.keys(decoded.error)).toEqual(['code'])
    expect(decoded.error.cause).toBeInstanceOf(TypeError)
    expect(decoded.error.cause.message).toBe('cause')
    expect(decoded.custom.name).toBe('CustomError')
    expect(decoded.custom).toBeInstanceOf(Error)
  })

  test('AggregateError, DOMException and non-enumerable error properties', () => {
    const aggregate = new AggregateError([new TypeError('inner')], 'many')
    const dom = new DOMException('aborted', 'AbortError')
    const hidden = Object.defineProperty(new Error('hidden'), 'detail', { value: 1 })
    const decoded: any = roundTrip({ aggregate, dom, hidden }).value
    expect(decoded.aggregate).toBeInstanceOf(AggregateError)
    expect(decoded.aggregate.message).toBe('many')
    expect(decoded.aggregate.errors).toEqual([new TypeError('inner')])
    expect(decoded.aggregate.errors[0]).toBeInstanceOf(TypeError)
    expect(decoded.dom).toBeInstanceOf(Error)
    expect(decoded.dom.name).toBe('AbortError')
    expect(decoded.dom.message).toBe('aborted')
    expect(decoded.dom.stack).toBe(dom.stack)
    expect(decoded.hidden.detail).toBe(1)
  })

  test('functions and symbols are dropped', () => {
    const result = roundTrip({ a: () => {}, b: [Symbol('b')] })
    expect(result.text).toMatchInlineSnapshot(`"[{"b":[null]}]"`)
  })

  test('toJSON follows JSON.stringify', () => {
    const inner = { x: 1 }
    const value = {
      plain: { toJSON: () => ({ inner, again: inner }) },
      instance: new (class Point {
        toJSON() {
          return 'point'
        }
      })(),
      nan: { toJSON: () => Number.NaN },
      date: { toJSON: () => new Date(0) },
      once: { toJSON: () => ({ toJSON: () => 'twice', nested: { toJSON: () => 'nested' } }) },
      list: [{ toJSON: () => undefined }],
    }
    const decoded = roundTrip(value).value
    expect(decoded).toStrictEqual(JSON.parse(JSON.stringify(value)))
    expect(decoded).toMatchInlineSnapshot(`
      {
        "date": {},
        "instance": "point",
        "list": [
          null,
        ],
        "nan": null,
        "once": {
          "nested": "nested",
        },
        "plain": {
          "again": {
            "x": 1,
          },
          "inner": {
            "x": 1,
          },
        },
      }
    `)
    expect(roundTrip({ toJSON: () => undefined }).value).toBe(null)
  })

  test('toJSON result is not tracked as a reference', () => {
    const date = new Date(0)
    const data = { at: date }
    const decoded = roundTrip({ json: { toJSON: () => data }, data, date }).value
    expect(decoded.json).toEqual({ at: date.toJSON() })
    expect(decoded.data).not.toBe(decoded.json)
    expect(decoded.data.at).toEqual(date)
    expect(decoded.date).toBe(decoded.data.at)
  })

  test('toJSON result that JSON.stringify rejects', () => {
    const bigint = { a: { toJSON: () => ({ n: 1n }) } }
    expect(() => encodeStructured(bigint)).not.toThrow()
    expect(() => stringifyStructured(bigint)).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: Do not know how to serialize a BigInt]`,
    )
    const cycle: any = { child: { toJSON: () => ({ parent: cycle }) } }
    expect(() => stringifyStructured(cycle)).toThrowErrorMatchingInlineSnapshot(`
      [TypeError: Converting circular structure to JSON
          --> starting at object with constructor 'Object'
          |     property 'child' -> object with constructor 'Object'
          --- property 'parent' closes the circle]
    `)
  })

  test('builtin with toJSON', () => {
    class JsonError extends Error {
      toJSON() {
        return { name: this.name, message: this.message }
      }
    }
    class JsonDate extends Date {
      override toJSON() {
        return 'json date'
      }
    }
    const value = {
      error: new JsonError('boom'),
      ownToJSON: Object.assign(new Error('own'), { toJSON: () => 'own json' }),
      date: new JsonDate(0),
      map: Object.assign(new Map([['k', 1]]), { toJSON: () => 'json map' }),
      plainDate: new Date(0),
      otherRealmDate: vm.runInNewContext('new Date(0)'),
      otherRealmJsonDate: vm.runInNewContext(
        'Object.assign(new Date(0), { toJSON: () => "json" })',
      ),
    }
    expect(roundTrip(value).value).toStrictEqual({
      error: { name: 'Error', message: 'boom' },
      ownToJSON: 'own json',
      date: 'json date',
      map: 'json map',
      plainDate: new Date(0),
      otherRealmDate: new Date(0),
      otherRealmJsonDate: 'json',
    })
  })

  test('class instances keep own properties', () => {
    class Point {
      constructor(public x: number) {}
    }
    expect(roundTrip(new Point(1)).text).toMatchInlineSnapshot(`"[{"x":1}]"`)
  })

  test('own __proto__ key holding NaN or on an Error', () => {
    const object = Object.defineProperty({}, '__proto__', { value: Number.NaN, enumerable: true })
    const error = Object.defineProperty(new Error('m'), '__proto__', { value: 1, enumerable: true })
    const result = roundTrip({ object, error }).value
    expect(Object.getOwnPropertyDescriptor(result.object, '__proto__')).toMatchInlineSnapshot(`
      {
        "configurable": true,
        "enumerable": true,
        "value": NaN,
        "writable": true,
      }
    `)
    expect(Object.getPrototypeOf(result.object)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(result.error, '__proto__')).toMatchInlineSnapshot(`
      {
        "configurable": true,
        "enumerable": true,
        "value": 1,
        "writable": true,
      }
    `)
    expect(result.error).toBeInstanceOf(Error)
  })

  test('leaves the input unchanged', () => {
    const shared = { x: 1 }
    const date = new Date(0)
    const value = { a: shared, b: shared, c: [shared], date, big: 1n }
    stringifyStructured(value)
    expect(value).toEqual({ a: shared, b: shared, c: [shared], date, big: 1n })
    expect(value.b).toBe(shared)
    expect(value.date).toBe(date)
  })

  test('never writes to the input', () => {
    const sets: PropertyKey[] = []
    const shared = { x: 1 }
    const value = new Proxy(
      { a: shared, b: shared, date: new Date(0), big: 1n },
      {
        set(target, key, next) {
          sets.push(key)
          return Reflect.set(target, key, next)
        },
      },
    )
    const decoded: any = roundTrip(value).value
    expect(sets).toEqual([])
    expect(decoded.b).toBe(decoded.a)
  })

  test('frozen container', () => {
    const shared = { x: 1 }
    const frozen = Object.freeze({ a: shared, b: shared, set: new Set([1]) })
    const decoded: any = roundTrip({ frozen, again: shared }).value
    expect(decoded.frozen.b).toBe(decoded.frozen.a)
    expect(decoded.again).toBe(decoded.frozen.a)
    expect(decoded.frozen.set).toEqual(new Set([1]))
  })

  test('accessor property', () => {
    const shared = { x: 1 }
    const value = {
      a: shared,
      get b() {
        return shared
      },
    }
    const decoded: any = roundTrip(value).value
    expect(decoded.b).toBe(decoded.a)
    expect(value.b).toBe(shared)
  })

  test('getter reading a repeated reference', () => {
    const shared = { x: 1 }
    const value: any = {
      a: shared,
      c: shared,
      get b() {
        return value.c
      },
    }
    const decoded: any = roundTrip(value).value
    expect(decoded.b).toBe(decoded.a)
  })
})

describe('parseStructured', () => {
  test('own __proto__ key', () => {
    const value = JSON.parse('{"__proto__": {"a": 1}}')
    Reflect.get(value, '__proto__').b = 2n
    const decoded = parseStructured(stringifyStructured(value))
    expect(Object.hasOwn(decoded, '__proto__')).toBe(true)
    expect(Reflect.get(decoded, '__proto__')).toEqual({ a: 1, b: 2n })
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype)
  })

  test('rejects an anchor path through an inherited key', () => {
    expect(() =>
      parseStructured('[{"a":1},[0,1,"__proto__"],[1,"polluted",-5],[]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor path key: __proto__]`)
    expect(() =>
      parseStructured(
        '[{"a":[0]},[0,2,"constructor","prototype",0,2,"","a"],[],[1,"polluted","Date",2]]',
      ),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor path key: constructor]`)
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false)
  })

  test('rejects an invalid anchor number', () => {
    expect(() =>
      parseStructured('[{},[],["__proto__","polluted","1337"],[]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor: __proto__]`)
    expect(() =>
      parseStructured('[{"a":1},[],["constructor","isArray",-1],[]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor: constructor]`)
    expect(() => parseStructured('[{},[],[5,"x",-1],[]]')).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: Invalid anchor: 5]`,
    )
    expect(() => parseStructured('[{},[0.5,0],[],[]]')).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: Invalid anchor: 0.5]`,
    )
    expect(Object.hasOwn(Array.prototype, 'polluted')).toBe(false)
    expect(Array.isArray).toBeTypeOf('function')
  })

  test('rejects a side list or Map contents that is not an array', () => {
    expect(() => parseStructured('[{},{"length":1e15},[],[]]')).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: Invalid side lists]`,
    )
    expect(() =>
      parseStructured('[{"m":{"length":1e15}},[0,1,"",1,1,"m"],[],[1,"m","Map",2]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid Map replacement]`)
  })

  test('rejects a reference that is not a number', () => {
    expect(() =>
      parseStructured('[{"a":0},[0,1,""],[1,"a",null],[]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor: null]`)
  })

  test('rejects a key that is not a string or number', () => {
    // `["__proto__"]` becomes the key `"__proto__"`, which would make `a` inherit from a Date
    expect(() =>
      parseStructured(
        '[{"a":{},"d":[0]},[0,2,"","a",0,2,"","d"],[1,["__proto__"],2],[1,"d","Date",2]]',
      ),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid key]`)
  })

  test('rejects an unknown builtin type or special value code', () => {
    expect(() =>
      parseStructured('[{"a":[]},[0,1,"",1,1,"a"],[],[1,"a","Foo",2]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid builtin type: Foo]`)
    expect(() =>
      parseStructured('[{"a":0},[0,1,""],[1,"a",-9],[]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor: -9]`)
    expect(() =>
      parseStructured('[{"a":0},[0,1,""],[1,"a",-1.5],[]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor: -1.5]`)
    expect(() =>
      parseStructured('[{"a":0},[0,1,""],[1,"a",[-2]],[]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Invalid anchor: -2]`)
  })

  test('rejects a repeated builtin replacement', () => {
    // tree `{ a: [1], b: 0 }`, builtins `root.a = new Set(root.a)` and `root.b = new Set(root.a)`.
    // n such entries over an n-item `a` would refill it n times, n² adds in total
    expect(() =>
      parseStructured('[{"a":[1],"b":0},[0,1,"",1,1,"a"],[],[1,"a","Set",2,1,"b","Set",2]]'),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Duplicate builtin replacement: 2]`)
    // the same tree, but anchors 2 and 3 both point at `root.a`,
    // builtins `root.a = new Set(anchor 2)` and `root.b = new Set(anchor 3)`
    expect(() =>
      parseStructured(
        '[{"a":[1],"b":0},[0,1,"",1,1,"a",1,1,"a"],[],[1,"a","Set",2,1,"b","Set",3]]',
      ),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: Duplicate builtin replacement: 3]`)
  })

  test('a patch or builtin naming __proto__ adds an own key', () => {
    // The encoder always leaves the key it patches in the tree. These payloads don't, so the
    // decoder creates the key, and it must not go through the `__proto__` setter.
    // tree `{ a: { x: 1 } }`, patch `root.__proto__ = root.a`
    const reference = parseStructured('[{"a":{"x":1}},[0,1,"",1,1,"a"],[1,"__proto__",2],[]]')
    expect(Object.getPrototypeOf(reference)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(reference, '__proto__')?.value).toBe(reference.a)
    // tree `{ a: [] }`, builtin `root.__proto__ = new Map(root.a)`
    const builtin = parseStructured('[{"a":[]},[0,1,"",1,1,"a"],[],[1,"__proto__","Map",2]]')
    expect(Object.getPrototypeOf(builtin)).toBe(Object.prototype)
    expect(Object.getOwnPropertyDescriptor(builtin, '__proto__')?.value).toBeInstanceOf(Map)
    // tree `{}`, patch `root.__proto__ = 1n`
    const bigint = parseStructured('[{},[0,1,""],[1,"__proto__","1"],[]]')
    expect(Object.getOwnPropertyDescriptor(bigint, '__proto__')?.value).toBe(1n)
  })
})
