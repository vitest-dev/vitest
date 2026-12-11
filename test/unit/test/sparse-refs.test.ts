import { describe, expect, test } from 'vitest'
import { reviveRefs, stringifyWithRefs } from '../../../packages/vitest/src/utils/sparse-refs'

function roundTrip(value: unknown, opaque?: ReadonlySet<unknown>) {
  const text = stringifyWithRefs(value, opaque)
  return { text, value: reviveRefs(JSON.parse(text)) }
}

describe('stringifyWithRefs', () => {
  test('tree is plain JSON', () => {
    const value = { a: [1, 'x', null, true], b: { c: {} } }
    const result = roundTrip(value)
    expect(result.text).toMatchInlineSnapshot(`"[{"a":[1,"x",null,true],"b":{"c":{}}}]"`)
    expect(result.value).toEqual(value)
  })

  test('root primitive', () => {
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
  })

  test('cycles', () => {
    const file: any = { name: 'file', tasks: [] }
    file.file = file
    const test1: any = { name: 'test', file, suite: file }
    file.tasks.push(test1)
    const result = roundTrip(file)
    expect(result.text).toMatchInlineSnapshot(
      `"[{"name":"file","tasks":[{"name":"test","file":0,"suite":0}],"file":0},[0,1,"",1,2,"tasks",0],[2,"file",1,2,"suite",1,1,"file",1]]"`,
    )
    const decoded: any = result.value
    expect(decoded.file).toBe(decoded)
    expect(decoded.tasks[0].file).toBe(decoded)
    expect(decoded.tasks[0].suite).toBe(decoded)
    expect(decoded.tasks[0].name).toBe('test')
  })

  test('shared references', () => {
    const shared = { x: 1 }
    const result = roundTrip([shared, { nested: [shared] }, shared])
    expect(result.text).toMatchInlineSnapshot(
      `"[[{"x":1},{"nested":[0]},0],[0,1,"",1,1,0,1,2,1,"nested"],[3,0,2,1,2,2]]"`,
    )
    const decoded: any = result.value
    expect(decoded[1].nested[0]).toBe(decoded[0])
    expect(decoded[2]).toBe(decoded[0])
    expect(decoded[0]).toEqual({ x: 1 })
  })

  test('undefined and functions are dropped', () => {
    const result = roundTrip({ a: undefined, b: [undefined, () => {}], c: () => {} })
    expect(result.text).toMatchInlineSnapshot(`"[{"b":[null,null]}]"`)
  })

  test('Error keeps own enumerable properties', () => {
    const error = Object.assign(new Error('boom'), { code: 'E_BOOM' })
    const result = roundTrip({ error, again: error })
    expect(result.text).toMatchInlineSnapshot(
      `"[{"error":{"code":"E_BOOM"},"again":0},[0,1,"",1,1,"error"],[1,"again",2]]"`,
    )
    const decoded: any = result.value
    expect(decoded.again).toBe(decoded.error)
  })

  test('toJSON', () => {
    const date = new Date(0)
    const shared = { toJSON: () => ({ replaced: true }) }
    const result = roundTrip({ date, shared, nested: { shared } })
    expect(result.text).toMatchInlineSnapshot(
      `"[{"date":"1970-01-01T00:00:00.000Z","shared":{"replaced":true},"nested":{"shared":{"replaced":true}}}]"`,
    )
  })

  test('toJSON result with references', () => {
    const inner = { x: 1 }
    const value = { a: { toJSON: () => ({ inner, again: inner }) } }
    const decoded: any = roundTrip(value).value
    expect(decoded.a.again).toBe(decoded.a.inner)
    expect(typeof value.a.toJSON).toBe('function')
  })

  test('restores the input', () => {
    const shared = { x: 1 }
    const value = { a: shared, b: shared, c: [shared] }
    stringifyWithRefs(value)
    expect(value.b).toBe(shared)
    expect(value.c[0]).toBe(shared)
  })

  test('frozen container', () => {
    const shared = { x: 1 }
    const frozen = Object.freeze({ a: shared, b: shared })
    const value = { frozen, again: shared }
    const result = roundTrip(value)
    expect(result.text).toMatchInlineSnapshot(
      `"[{"frozen":{"a":{"x":1},"b":0},"again":0},[0,1,"",1,1,"frozen",2,1,"a"],[2,"b",3,1,"again",3]]"`,
    )
    const decoded: any = result.value
    expect(decoded.frozen.b).toBe(decoded.frozen.a)
    expect(decoded.again).toBe(decoded.frozen.a)
    expect(frozen.b).toBe(shared)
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

  test('opaque objects are written without references', () => {
    const shared = { x: 1 }
    const opaque = { a: shared, b: shared }
    const result = roundTrip([opaque, shared], new Set([opaque]))
    expect(result.text).toMatchInlineSnapshot(`"[[{"a":{"x":1},"b":{"x":1}},{"x":1}]]"`)
  })
})
