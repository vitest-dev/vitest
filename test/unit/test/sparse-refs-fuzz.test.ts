import type { RandomSource } from 'vitest'
import { parseStructured, stringifyStructured } from '@vitest/utils/serialize'
import { expect, test } from 'vitest'

// A value is generated as a plain description and built afterwards, so each check gets fresh objects
// and the shrunk description can be printed.
type Key = string
type Spec =
  | { kind: 'primitive'; value: unknown }
  | { kind: 'object'; nullPrototype: boolean; entries: [Key, Spec][] }
  | { kind: 'array'; items: Spec[] }
  | { kind: 'map'; entries: [Spec, Spec][] }
  | { kind: 'set'; items: Spec[] }
  | { kind: 'date'; time: number }
  | { kind: 'regexp'; source: string; flags: string }
  | {
      kind: 'error'
      type: 'Error' | 'TypeError' | 'RangeError'
      message: string
      cause?: Spec
      entries: [Key, Spec][]
    }

// an edit points a container at an object after building, which adds cycles and shared objects
type Edit = [container: number, key: Key, target: number]
type Graph = [spec: Spec, edits: Edit[]]

const ERROR_KEYS = ['name', 'message', 'stack', 'cause', 'errors']

const KEYS = ['', '0', '1', 'a', 'constructor', 'toString', 'hasOwnProperty', '__proto__', 'size']

const PRIMITIVES = [
  undefined,
  null,
  true,
  false,
  0,
  -0,
  Number.NaN,
  Infinity,
  -Infinity,
  '',
  '0',
  'undefined',
]

const KINDS = ['primitive', 'object', 'array', 'map', 'set', 'date', 'regexp', 'error'] as const

function generateKey(random: RandomSource): Key {
  return random.bool() ? random.pick(KEYS) : random.string({ max: 3 })
}

function generatePrimitive(random: RandomSource): unknown {
  switch (random.pick(['constant', 'double', 'string', 'bigint'])) {
    case 'constant':
      return random.pick(PRIMITIVES)
    case 'double':
      return generateDouble(random)
    case 'string':
      return random.string({ max: 10 })
    default: {
      const digits = random.string({ min: 1, max: 80 }, '0123456789')
      return random.bool() ? -BigInt(digits) : BigInt(digits)
    }
  }
}

const DOUBLE_EDGES = [Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER, Number.EPSILON]

// a random exponent reaches huge and tiny values, which a uniform `random.float()` almost never gives
function generateDouble(random: RandomSource): number {
  const sign = () => (random.bool() ? -1 : 1)
  switch (random.pick(['small', 'int32', 'edge', 'exponent'])) {
    case 'small':
      return random.int(-1000, 1000, { edgeCases: true })
    case 'int32':
      return random.int(-(2 ** 31), 2 ** 31 - 1, { edgeCases: true })
    case 'edge':
      return sign() * random.pick(DOUBLE_EDGES)
    default:
      return sign() * random.float(1, 2) * 2 ** random.int(-1074, 1023, { edgeCases: true })
  }
}

// a container is less likely at each level, so the tree stays small
function generateSpec(random: RandomSource, depth = 0): Spec {
  return random.span('spec', (): Spec => {
    const kind = random.bool(0.8 ** depth) ? random.pick(KINDS) : 'primitive'
    const child = () => generateSpec(random, depth + 1)
    switch (kind) {
      case 'primitive':
        return { kind, value: generatePrimitive(random) }
      case 'object':
        return {
          kind,
          nullPrototype: random.bool(),
          entries: random.many('entries', () => [generateKey(random), child()], { max: 4 }),
        }
      case 'array':
        return { kind, items: random.many('items', child, { max: 4 }) }
      case 'map':
        return { kind, entries: random.many('entries', () => [child(), child()], { max: 3 }) }
      case 'set':
        return { kind, items: random.many('items', child, { max: 3 }) }
      case 'date':
        return {
          kind,
          time: random.bool(0.1) ? Number.NaN : random.int(-8.64e15, 8.64e15, { edgeCases: true }),
        }
      case 'regexp':
        return {
          kind,
          source: random.pick(['a+', 'x', '[/]\\d', '^$']),
          flags: random.pick(['', 'gi', 'u', 'ms']),
        }
      case 'error':
        return {
          kind,
          type: random.pick(['Error', 'TypeError', 'RangeError'] as const),
          message: random.string({ max: 10 }),
          ...(random.bool() ? { cause: child() } : {}),
          entries: random
            .many('entries', (): [Key, Spec] => [generateKey(random), child()], { max: 2 })
            .filter(([key]) => !ERROR_KEYS.includes(key)),
        }
    }
  })
}

function generateGraph(random: RandomSource): Graph {
  return [
    generateSpec(random),
    random.many('edits', (): Edit => [random.int(0, 31), generateKey(random), random.int(0, 31)], {
      max: 4,
    }),
  ]
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function generateJson(random: RandomSource, depth = 0): Json {
  return random.span('json', (): Json => {
    const kinds = ['null', 'boolean', 'number', 'string', 'array', 'object'] as const
    const child = () => generateJson(random, depth + 1)
    switch (random.pick(random.bool(0.8 ** depth) ? kinds : kinds.slice(0, 4))) {
      case 'null':
        return null
      case 'boolean':
        return random.bool()
      case 'number':
        return generateDouble(random)
      case 'string':
        return random.string({ max: 10 })
      case 'array':
        return random.many('items', child)
      case 'object':
        return Object.fromEntries(random.many('entries', () => [generateKey(random), child()]))
    }
  })
}

function buildGraph([spec, edits]: Graph): unknown {
  // build the tree, collecting its objects
  const containers: object[] = []
  const targets: object[] = []
  const root = buildTree(spec, containers, targets)
  // add a reference from a container to any object, which makes it shared or a cycle
  if (containers.length) {
    for (const [from, key, to] of edits) {
      const container: any = containers[from % containers.length]
      const target = targets[to % targets.length]
      if (container instanceof Map) {
        container.set(key, target)
      } else if (container instanceof Set) {
        container.add(target)
      } else if (Array.isArray(container)) {
        container.push(target)
      } else if (!(container instanceof Error && ERROR_KEYS.includes(key))) {
        setOwn(container, key, target)
      }
    }
  }
  return root
}

// every object goes into `targets`, and those that hold other values into `containers` too
function buildTree(spec: Spec, containers: object[], targets: object[]): unknown {
  const build = (child: Spec) => buildTree(child, containers, targets)
  const add = <T extends object>(object: T, isContainer = true): T => {
    if (isContainer) {
      containers.push(object)
    }
    targets.push(object)
    return object
  }
  switch (spec.kind) {
    case 'primitive':
      return spec.value
    case 'object': {
      const object = add(spec.nullPrototype ? Object.create(null) : {})
      for (const [key, child] of spec.entries) {
        setOwn(object, key, build(child))
      }
      return object
    }
    case 'array': {
      const array: unknown[] = add([])
      for (const item of spec.items) {
        array.push(build(item))
      }
      return array
    }
    case 'map': {
      const map = add(new Map())
      for (const [key, value] of spec.entries) {
        map.set(build(key), build(value))
      }
      return map
    }
    case 'set': {
      const set = add(new Set())
      for (const item of spec.items) {
        set.add(build(item))
      }
      return set
    }
    case 'date':
      return add(new Date(spec.time), false)
    case 'regexp':
      return add(new RegExp(spec.source, spec.flags), false)
    case 'error': {
      const error = new globalThis[spec.type](spec.message)
      // the same for every build, so two builds of one description are equal
      error.stack = `${spec.type}: ${spec.message}`
      add(error)
      if (spec.cause) {
        error.cause = build(spec.cause)
      }
      for (const [key, child] of spec.entries) {
        setOwn(error, key, build(child))
      }
      return error
    }
  }
}

function setOwn(object: any, key: Key, value: unknown) {
  Object.defineProperty(object, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

// Returns the first path where `actual` differs from `expected`, comparing identity as a shape:
// the same object seen twice in `expected` must be the same object in `actual`.
// `toStrictEqual` doesn't fit: it treats a shared object and two equal copies as equal, ignores
// an Error's `stack` and Map and Set order, and rejects the plain object a null-prototype input
// decodes to.
// With `dropsUndefined`, an object key holding `undefined` in `expected` must be missing in `actual`,
// and any other `undefined` must be `null`.
function findDifference(
  expected: any,
  actual: any,
  dropsUndefined: boolean,
  seen = new Map<unknown, unknown>(),
  path = '$',
): string | undefined {
  if (typeof expected !== 'object' || expected === null) {
    return Object.is(expected, actual) ||
      (dropsUndefined && expected === undefined && actual === null)
      ? undefined
      : `${path}: ${String(expected)} vs ${String(actual)}`
  }
  if (typeof actual !== 'object' || actual === null) {
    return `${path}: object vs ${String(actual)}`
  }
  if (seen.has(expected)) {
    return seen.get(expected) === actual ? undefined : `${path}: not the same object`
  }
  seen.set(expected, actual)
  const tag = Object.prototype.toString.call(expected)
  if (tag !== Object.prototype.toString.call(actual)) {
    return `${path}: ${tag} vs ${Object.prototype.toString.call(actual)}`
  }
  if (expected instanceof Date) {
    return Object.is(expected.getTime(), actual.getTime()) ? undefined : `${path}: time`
  }
  if (expected instanceof RegExp) {
    return expected.source === actual.source && expected.flags === actual.flags
      ? undefined
      : `${path}: regexp`
  }
  if (expected instanceof Map || expected instanceof Set) {
    // a Map's entries are flattened to keys and values, but not an array held in a Set
    const source = dropsUndefined ? withNull(expected) : expected
    const a = source instanceof Map ? [...source].flat() : [...source]
    const b = actual instanceof Map ? [...actual].flat() : [...actual]
    if (a.length !== b.length) {
      return `${path}: size`
    }
    for (let i = 0; i < a.length; i++) {
      const difference = findDifference(a[i], b[i], dropsUndefined, seen, `${path}<${i}>`)
      if (difference) {
        return difference
      }
    }
    return
  }
  if (expected instanceof Error) {
    for (const key of ['name', 'message', 'stack'] as const) {
      if (expected[key] !== actual[key]) {
        return `${path}.${key}`
      }
    }
    const hasCause = dropsUndefined ? expected.cause !== undefined : 'cause' in expected
    if (hasCause !== 'cause' in actual) {
      return `${path}.cause: presence`
    }
    const difference = findDifference(
      expected.cause,
      actual.cause,
      dropsUndefined,
      seen,
      `${path}.cause`,
    )
    if (difference) {
      return difference
    }
  }
  const keys = Object.keys(expected).filter(
    (key) =>
      !(expected instanceof Error && key === 'cause') &&
      (!dropsUndefined || Array.isArray(expected) || expected[key] !== undefined),
  )
  const actualKeys = Object.keys(actual).filter(
    (key) => !(actual instanceof Error && key === 'cause'),
  )
  if (keys.sort().join('\0') !== actualKeys.sort().join('\0')) {
    return `${path}: keys ${JSON.stringify(keys)} vs ${JSON.stringify(actualKeys)}`
  }
  for (const key of keys) {
    const difference = findDifference(
      expected[key],
      actual[key],
      dropsUndefined,
      seen,
      `${path}.${key}`,
    )
    if (difference) {
      return difference
    }
  }
}

// `undefined` as `null`, which can merge two Set items or two Map keys
function withNull(value: Map<unknown, unknown> | Set<unknown>) {
  const toNull = (v: unknown) => (v === undefined ? null : v)
  return value instanceof Map
    ? new Map([...value].map(([k, v]) => [toNull(k), toNull(v)]))
    : new Set([...value].map(toNull))
}

const options = { repeats: 99, shrink: true }

test.for([false, true])(
  'round-trips cycles, shared objects, special values and builtins (keepUndefined: %s)',
  options,
  (keepUndefined, { random }) => {
    const value = buildGraph(generateGraph(random))
    const text = stringifyStructured(value, { keepUndefined })
    expect(findDifference(value, parseStructured(text), !keepUndefined)).toBeUndefined()
  },
)

test('leaves the input unchanged', options, ({ random }) => {
  const graph = generateGraph(random)
  const value = buildGraph(graph)
  stringifyStructured(value)
  expect(findDifference(buildGraph(graph), value, false)).toBeUndefined()
})

test('plain JSON has no side lists', options, ({ random }) => {
  // a generated double can be -0, NaN or ±Infinity, which JSON writes as 0 or null
  const value = JSON.parse(JSON.stringify(generateJson(random)))
  expect(stringifyStructured(value)).toBe(JSON.stringify([value]))
})
