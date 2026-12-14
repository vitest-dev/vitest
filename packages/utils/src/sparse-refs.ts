// Encoded text is `[tree]`, or `[tree, anchors, patches, builtins]` when a patch is needed.
// - tree: plain JSON of the value. An object seen a second time and a `BigInt` are written as `0`,
//   and a builtin is written as its replacement (a `Set` as the array of its values, for example).
// - anchors: objects the decoder needs to find, as a flat list of
//   `parentAnchor, keyCount, ...keys` (a path from an earlier anchor).
//   Anchor 0 is a holder `{ '': tree }`.
// - patches: flat `containerAnchor, key, value` triples. A value of 0 or more is a reference
//   to that anchor, a string is a `BigInt`, and a negative number is one of the codes below.
// - builtins: flat `containerAnchor, key, type, replacementAnchor` quadruples.

type Key = string | number
type Container = Record<Key, unknown>
type BuiltinType = 'Date' | 'RegExp' | 'Map' | 'Set' | 'Error'

const UNDEFINED = -1
const NAN = -2
const POSITIVE_INFINITY = -3
const NEGATIVE_INFINITY = -4
const NEGATIVE_ZERO = -5

const CODES: Record<number, unknown> = {
  [UNDEFINED]: undefined,
  [NAN]: Number.NaN,
  [POSITIVE_INFINITY]: Number.POSITIVE_INFINITY,
  [NEGATIVE_INFINITY]: Number.NEGATIVE_INFINITY,
  [NEGATIVE_ZERO]: -0,
}

const ERROR_CONSTRUCTORS = [
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
]
const ERROR_HIDDEN_KEYS = new Set(['name', 'message', 'stack', 'cause', 'errors'])

const CANNOT_MUTATE = Symbol('cannot mutate')
const objectToString = Object.prototype.toString

export function parseStructured(text: string): any {
  return reviveStructured(JSON.parse(text))
}

export function reviveStructured(
  parsed: [tree: unknown, anchors?: Key[], patches?: Key[], builtins?: Key[]],
): any {
  const [tree, a, p, b] = parsed
  if (!a || !p || !b) {
    return tree
  }
  const holder: Container = { '': tree }
  const anchors: any[] = [holder]
  for (let i = 0; i < a.length;) {
    let o = anchors[a[i++] as number]
    const n = a[i++] as number
    for (let j = 0; j < n; j++) {
      o = o[a[i++]]
    }
    anchors.push(o)
  }
  // primitives first, because builtins are built from their replacements
  for (let i = 0; i < p.length; i += 3) {
    const value = p[i + 2]
    if (typeof value === 'string') {
      anchors[p[i] as number][p[i + 1]] = BigInt(value)
    } else if (value < 0) {
      anchors[p[i] as number][p[i + 1]] = CODES[value]
    }
  }
  const built = new Map<number, any>()
  for (let i = 0; i < b.length; i += 4) {
    const object = createBuiltin(b[i + 2] as BuiltinType, anchors[b[i + 3] as number])
    built.set(b[i + 3] as number, object)
    anchors[b[i] as number][b[i + 1]] = object
  }
  for (let i = 0; i < p.length; i += 3) {
    const value = p[i + 2]
    if (typeof value === 'number' && value >= 0) {
      anchors[p[i] as number][p[i + 1]] = built.get(value) ?? anchors[value]
    }
  }
  // containers are filled last, when their contents are complete
  for (let i = 0; i < b.length; i += 4) {
    fillBuiltin(b[i + 2] as BuiltinType, built.get(b[i + 3] as number), anchors[b[i + 3] as number])
  }
  return holder['']
}

function createBuiltin(type: BuiltinType, replacement: any): unknown {
  switch (type) {
    case 'Date':
      return new Date(replacement[0])
    case 'RegExp':
      return new RegExp(replacement[0], replacement[1])
    case 'Map':
      return new Map()
    case 'Set':
      return new Set()
    case 'Error': {
      const name = ERROR_CONSTRUCTORS.includes(replacement.name) ? replacement.name : 'Error'
      return name === 'AggregateError'
        ? new AggregateError([], replacement.message)
        : new (globalThis as any)[name]()
    }
  }
}

function fillBuiltin(type: BuiltinType, object: any, replacement: any): void {
  if (type === 'Map') {
    for (let i = 0; i < replacement.length; i += 2) {
      object.set(replacement[i], replacement[i + 1])
    }
  } else if (type === 'Set') {
    for (let i = 0; i < replacement.length; i++) {
      object.add(replacement[i])
    }
  } else if (type === 'Error') {
    for (const key in replacement) {
      if (key === 'name' && replacement.name === object.name) {
        continue
      }
      Object.defineProperty(object, key, {
        value: replacement[key],
        writable: true,
        configurable: true,
        enumerable: !ERROR_HIDDEN_KEYS.has(key),
      })
    }
  }
}

function toReplacement(value: object): [BuiltinType, object] | undefined {
  switch (objectToString.call(value)) {
    case '[object Date]':
      return ['Date', [(value as Date).getTime()]]
    case '[object RegExp]':
      return ['RegExp', [(value as RegExp).source, (value as RegExp).flags]]
    case '[object Map]': {
      const entries: unknown[] = []
      for (const [k, v] of value as Map<unknown, unknown>) {
        entries.push(k, v)
      }
      return ['Map', entries]
    }
    case '[object Set]':
      return ['Set', [...(value as Set<unknown>)]]
    case '[object Error]':
    case '[object DOMException]': {
      const error = value as Error
      const replacement: Record<string, unknown> = {
        name: error.name,
        message: error.message,
        stack: error.stack,
      }
      for (const key of Object.getOwnPropertyNames(error)) {
        replacement[key] = Reflect.get(error, key)
      }
      if ('cause' in error) {
        replacement.cause = error.cause
      }
      return ['Error', replacement]
    }
  }
}

function isObject(value: unknown): value is Container {
  return typeof value === 'object' && value !== null
}

/**
 * Serializes a value to JSON text that `parseStructured` restores with cycles, shared objects,
 * `undefined`, `NaN`, `±Infinity`, `-0`, `BigInt`, `Date`, `RegExp`, `Map`, `Set` and `Error`
 * (name, message, stack, cause and own properties; a `DOMException` comes back as an `Error`).
 *
 * It differs from `structuredClone` on purpose in two ways:
 * functions are dropped instead of throwing, and `toJSON` is honored as in `JSON.stringify`.
 */
export function stringifyStructured(value: unknown): string {
  try {
    return encode(value, true)
  } catch (error) {
    if (error === CANNOT_MUTATE) {
      return encode(value, false)
    }
    throw error
  }
}

// `mutate` writes substitutes into the input and restores them right after `JSON.stringify`,
// which is faster than a replacer, but code run by the walk (getters, `toJSON`, Proxy traps) sees them
function encode(value: unknown, mutate: boolean): string {
  const holder: Container = { '': value }
  const ids = new Map<unknown, number>([[holder, 0]])
  const parentOf = [-1]
  const keyOf: Key[] = ['']
  const patches: [container: number, key: Key, value: Key][] = []
  const builtins: [container: number, key: Key, type: BuiltinType, replacement: number][] = []
  const substitutes = new Map<Container, Map<string, unknown>>()
  const restores: [Container, Key, unknown][] = []

  function substitute(container: Container, key: Key, next: unknown) {
    if (mutate) {
      if (Object.getOwnPropertyDescriptor(container, key)?.writable !== true) {
        throw CANNOT_MUTATE
      }
      restores.push([container, key, container[key]])
      try {
        container[key] = next
      } catch {
        // typed arrays reject values of another type
        throw CANNOT_MUTATE
      }
      return
    }
    let map = substitutes.get(container)
    if (!map) {
      map = new Map()
      substitutes.set(container, map)
    }
    map.set(String(key), next)
  }

  function visit(container: Container, containerId: number, key: Key) {
    const value = container[key]
    switch (typeof value) {
      case 'undefined':
        patches.push([containerId, key, UNDEFINED])
        return
      case 'number':
        if (!Number.isFinite(value)) {
          patches.push([
            containerId,
            key,
            Number.isNaN(value) ? NAN : value > 0 ? POSITIVE_INFINITY : NEGATIVE_INFINITY,
          ])
        } else if (Object.is(value, -0)) {
          patches.push([containerId, key, NEGATIVE_ZERO])
        }
        return
      case 'bigint':
        patches.push([containerId, key, value.toString()])
        substitute(container, key, 0)
        return
      case 'object':
        break
      default:
        return
    }
    if (!isObject(value)) {
      return
    }
    const seen = ids.get(value)
    if (seen !== undefined) {
      patches.push([containerId, key, seen])
      substitute(container, key, 0)
      return
    }
    let node: Container = value
    let builtin: BuiltinType | undefined
    const prototype = Object.getPrototypeOf(value)
    const replacement =
      prototype !== Object.prototype && prototype !== null && !Array.isArray(value)
        ? toReplacement(value)
        : undefined
    if (replacement && isObject(replacement[1])) {
      node = replacement[1]
      builtin = replacement[0]
    } else if (typeof value.toJSON === 'function') {
      const next: unknown = value.toJSON(String(key))
      if (!isObject(next)) {
        return
      }
      const nextSeen = ids.get(next)
      if (nextSeen !== undefined) {
        ids.set(value, nextSeen)
        patches.push([containerId, key, nextSeen])
        substitute(container, key, 0)
        return
      }
      node = next
    }
    const id = parentOf.length
    ids.set(value, id)
    ids.set(node, id)
    parentOf.push(containerId)
    keyOf.push(key)
    if (builtin) {
      builtins.push([containerId, key, builtin, id])
    }
    if (node !== value) {
      substitute(container, key, node)
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node, id, i)
      }
    } else {
      const keys = Object.keys(node)
      for (let i = 0; i < keys.length; i++) {
        visit(node, id, keys[i])
      }
    }
  }

  let tree: string | undefined
  try {
    visit(holder, 0, '')
    if (mutate || substitutes.size === 0) {
      tree = JSON.stringify(holder[''])
    } else {
      const root = substitutes.get(holder)?.get('') ?? value
      tree = JSON.stringify(root, function (this: Container, key, value) {
        const map = substitutes.get(this)
        return map?.has(key) ? map.get(key) : value
      })
    }
  } finally {
    for (let i = restores.length - 1; i >= 0; i--) {
      const [container, key, original] = restores[i]
      container[key] = original
    }
  }
  if (tree === undefined) {
    return '[]'
  }
  if (patches.length === 0 && builtins.length === 0) {
    return `[${tree}]`
  }
  // ids are in visit order, so an anchor's ancestors are numbered before it
  const isAnchor = new Uint8Array(parentOf.length)
  isAnchor[0] = 1
  for (const [container, , target] of patches) {
    isAnchor[container] = 1
    if (typeof target === 'number' && target >= 0) {
      isAnchor[target] = 1
    }
  }
  for (const [container, , , replacement] of builtins) {
    isAnchor[container] = 1
    isAnchor[replacement] = 1
  }
  const anchorOf = new Int32Array(parentOf.length)
  const anchors: Key[] = []
  const path: Key[] = []
  let count = 1
  for (let id = 1; id < parentOf.length; id++) {
    if (!isAnchor[id]) {
      continue
    }
    path.length = 0
    let p = id
    do {
      path.push(keyOf[p])
      p = parentOf[p]
    } while (!isAnchor[p])
    anchors.push(anchorOf[p], path.length)
    for (let i = path.length - 1; i >= 0; i--) {
      anchors.push(path[i])
    }
    anchorOf[id] = count++
  }
  const p: Key[] = []
  for (const [container, key, target] of patches) {
    p.push(
      anchorOf[container],
      key,
      typeof target === 'number' && target >= 0 ? anchorOf[target] : target,
    )
  }
  const b: Key[] = []
  for (const [container, key, type, replacement] of builtins) {
    b.push(anchorOf[container], key, type, anchorOf[replacement])
  }
  return `[${tree},${JSON.stringify(anchors)},${JSON.stringify(p)},${JSON.stringify(b)}]`
}
