// The tree is plain JSON. Only what JSON can't express, such as a cycle, a shared object,
// a special value or a builtin, goes into side lists that point into the tree by anchor number.
// Most of a value needs no pointer, hence "sparse", unlike flatted, which numbers every object
// and string. The anchor numbers are the "refs".
//
// - special value: `undefined`, `NaN`, `±Infinity`, `-0` or `BigInt`, which JSON can't write.
//   `undefined` is left to `JSON.stringify`, which drops it or writes `null` in an array,
//   unless `keepUndefined` is set.
// - builtin: `Date`, `RegExp`, `Map`, `Set` or `Error`, written as a plain JSON replacement
//   (a `Date` as `[time]`, a `Map` as `[key, value, ...]`) and rebuilt from it.
//   A `Map`, `Set` or `Error` replacement holds nested values, encoded like any other value.
//
// Encoded text is `[]` for `undefined` or a function, `[tree]` when nothing needs fixing,
// and `[tree, anchorPaths, patches, builtins]` otherwise.
// - tree: plain JSON of the value. An object seen a second time is written as `0`,
//   and a builtin as its replacement.
// - anchorPaths: the objects the decoder needs to find, each written as
//   `parentAnchor, keyCount, ...keys` (a path from an earlier anchor).
//   Anchor 0 is the holder `{ '': tree }`, which isn't written, so the root can be patched too.
// - patches: flat `containerAnchor, key, value` triples. A value of 0 or more is a reference
//   to that anchor. Otherwise it is a special value, as a negative code or a `BigInt`'s digits.
// - builtins: flat `containerAnchor, key, type, replacementAnchor` quadruples.

type Key = string | number
interface EncodeStructuredOptions {
  /**
   * Keep `undefined` instead of dropping it or writing `null` in an array, as `JSON.stringify` does.
   * @default false
   */
  keepUndefined?: boolean
}
type Container = Record<Key, unknown>
type BuiltinType = 'Date' | 'RegExp' | 'Map' | 'Set' | 'Error'
type Patch = [container: number, key: Key, value: Key]
type Builtin = [container: number, key: Key, type: BuiltinType, replacement: number]
// Ids are visit ids, given in the order the walk first meets a container, with 0 for the holder.
// A parent's id is therefore smaller than its children's. `patches` and `builtins` hold these ids
// too, and `encodeSideLists` turns the ones they need into anchor numbers.
interface EncodeState {
  keepUndefined: boolean
  // the original value and its replacement or `toJSON` result share an id
  ids: Map<unknown, number>
  parents: number[]
  parentKeys: Key[]
  patches: Patch[]
  builtins: Builtin[]
}
export type EncodedStructured = [
  tree?: unknown,
  anchorPaths?: Key[],
  patches?: Key[],
  builtins?: Key[],
]

const UNDEFINED = -1
const NAN = -2
const POSITIVE_INFINITY = -3
const NEGATIVE_INFINITY = -4
const NEGATIVE_ZERO = -5

const SPECIAL_VALUES: Record<number, unknown> = {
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

const objectToString = Object.prototype.toString

/**
 * Serializes a value to JSON text that `parseStructured` restores with cycles, shared objects,
 * `NaN`, `±Infinity`, `-0`, `BigInt`, `Date`, `RegExp`, `Map`, `Set` and `Error`
 * (name, message, stack, cause and own properties; a `DOMException` comes back as an `Error`),
 * and `undefined` when `keepUndefined` is set.
 *
 * Other values follow `JSON.stringify`. `undefined` and functions are dropped (or written as
 * `null` in an array), `toJSON` is honored, and other objects come back as plain objects.
 * Use `serializeValue` instead for a thrown value that only needs to be shown.
 */
export function stringifyStructured(value: unknown, options?: EncodeStructuredOptions): string {
  return JSON.stringify(encodeStructured(value, options))
}

/**
 * Returns the value that `stringifyStructured` passes to `JSON.stringify`, to embed it in a larger
 * value that goes through `JSON.stringify`.
 * Unchanged parts of the input are reused, so write it before the input changes.
 */
export function encodeStructured(
  value: unknown,
  options?: EncodeStructuredOptions,
): EncodedStructured {
  const state: EncodeState = {
    keepUndefined: options?.keepUndefined ?? false,
    ids: new Map(),
    parents: [-1],
    parentKeys: [''],
    patches: [],
    builtins: [],
  }
  const tree = encodeVisit(state, value, 0, '')
  if (tree === undefined || typeof tree === 'function' || typeof tree === 'symbol') {
    return []
  }
  if (state.patches.length === 0 && state.builtins.length === 0) {
    return [tree]
  }
  const [anchorPaths, patches, builtins] = encodeSideLists(state)
  return [tree, anchorPaths, patches, builtins]
}

// returns what to write in the tree: the value itself when nothing inside it changes,
// otherwise a copy, a replacement, a `toJSON` result or `0`
function encodeVisit(state: EncodeState, value: unknown, containerId: number, key: Key): unknown {
  // a special value becomes a patch and is left for `JSON.stringify`, which writes `null` or `0`.
  // A `BigInt` would make it throw, so it is written as `0`
  switch (typeof value) {
    case 'undefined':
      if (state.keepUndefined) {
        state.patches.push([containerId, key, UNDEFINED])
      }
      return value
    case 'number':
      if (!Number.isFinite(value)) {
        state.patches.push([
          containerId,
          key,
          Number.isNaN(value) ? NAN : value > 0 ? POSITIVE_INFINITY : NEGATIVE_INFINITY,
        ])
      } else if (Object.is(value, -0)) {
        state.patches.push([containerId, key, NEGATIVE_ZERO])
      }
      return value
    case 'bigint':
      state.patches.push([containerId, key, value.toString()])
      return 0
    case 'object':
      break
    default:
      return value
  }
  if (!isObject(value)) {
    return value
  }
  // an object seen before becomes a reference
  const seen = state.ids.get(value)
  if (seen !== undefined) {
    state.patches.push([containerId, key, seen])
    return 0
  }
  // a builtin is walked as its replacement, and an object with `toJSON` as its result
  let node: Container = value
  let builtinType: BuiltinType | undefined
  const prototype = Object.getPrototypeOf(value)
  const encodedBuiltin =
    prototype !== Object.prototype && prototype !== null && !Array.isArray(value)
      ? encodeBuiltin(value)
      : undefined
  if (encodedBuiltin) {
    builtinType = encodedBuiltin[0]
    node = encodedBuiltin[1] as Container
  } else if (typeof value.toJSON === 'function') {
    const json: unknown = value.toJSON(String(key))
    if (!isObject(json)) {
      return json
    }
    const jsonSeen = state.ids.get(json)
    if (jsonSeen !== undefined) {
      state.ids.set(value, jsonSeen)
      state.patches.push([containerId, key, jsonSeen])
      return 0
    }
    node = json
  }
  const id = state.parents.length
  state.ids.set(value, id)
  state.ids.set(node, id)
  state.parents.push(containerId)
  state.parentKeys.push(key)
  if (builtinType) {
    state.builtins.push([containerId, key, builtinType, id])
  }
  // a container is copied only once a child is written differently
  if (Array.isArray(node)) {
    let copy: unknown[] | undefined
    for (let i = 0; i < node.length; i++) {
      const child = node[i]
      const next = encodeVisit(state, child, id, i)
      if (copy) {
        copy[i] = next
      } else if (next !== child) {
        copy = node.slice(0, i)
        copy[i] = next
      }
    }
    return copy ?? node
  }
  const keys = Object.keys(node)
  let copy: Container | undefined
  for (let i = 0; i < keys.length; i++) {
    const child = node[keys[i]]
    const next = encodeVisit(state, child, id, keys[i])
    if (!copy && next !== child) {
      copy = {}
      for (let j = 0; j < i; j++) {
        setOwn(copy, keys[j], node[keys[j]])
      }
    }
    if (copy) {
      setOwn(copy, keys[i], next)
    }
  }
  return copy ?? node
}

function encodeSideLists({
  parents,
  parentKeys,
  patches,
  builtins,
}: EncodeState): [anchorPaths: Key[], patches: Key[], builtins: Key[]] {
  // mark the ids that the side lists mention, plus the holder
  const isAnchor = new Uint8Array(parents.length)
  isAnchor[0] = 1
  for (const [container, , value] of patches) {
    isAnchor[container] = 1
    if (typeof value === 'number' && value >= 0) {
      isAnchor[value] = 1
    }
  }
  for (const [container, , , replacement] of builtins) {
    isAnchor[container] = 1
    isAnchor[replacement] = 1
  }
  // write each anchor as a path from its nearest ancestor anchor and number it.
  // Ids are in visit order, so that ancestor already has its number
  const anchorNumbers = new Int32Array(parents.length)
  const anchorPaths: Key[] = []
  const path: Key[] = []
  let nextAnchor = 1
  for (let id = 1; id < parents.length; id++) {
    if (!isAnchor[id]) {
      continue
    }
    path.length = 0
    let ancestor = id
    do {
      path.push(parentKeys[ancestor])
      ancestor = parents[ancestor]
    } while (!isAnchor[ancestor])
    anchorPaths.push(anchorNumbers[ancestor], path.length)
    for (let i = path.length - 1; i >= 0; i--) {
      anchorPaths.push(path[i])
    }
    anchorNumbers[id] = nextAnchor++
  }
  // rewrite patches and builtins from visit ids to anchor numbers
  const encodedPatches: Key[] = []
  for (const [container, key, value] of patches) {
    encodedPatches.push(
      anchorNumbers[container],
      key,
      typeof value === 'number' && value >= 0 ? anchorNumbers[value] : value,
    )
  }
  const encodedBuiltins: Key[] = []
  for (const [container, key, type, replacement] of builtins) {
    encodedBuiltins.push(anchorNumbers[container], key, type, anchorNumbers[replacement])
  }
  return [anchorPaths, encodedPatches, encodedBuiltins]
}

/**
 * Restores a value from the text that `stringifyStructured` writes.
 */
export function parseStructured(text: string): any {
  return decodeStructured(JSON.parse(text))
}

/**
 * Restores a value from the JSON value that `encodeStructured` returns.
 * It modifies `encoded` and reuses its objects in the result.
 */
export function decodeStructured(encoded: EncodedStructured): any {
  const [tree, anchorPaths, patches, builtins] = encoded
  if (!anchorPaths || !patches || !builtins) {
    return tree
  }
  if (!Array.isArray(anchorPaths) || !Array.isArray(patches) || !Array.isArray(builtins)) {
    throw new TypeError('Invalid side lists')
  }
  const holder: Container = { '': tree }
  const anchors: any[] = [holder]
  // find each anchor by following its path from an earlier anchor
  for (let i = 0; i < anchorPaths.length;) {
    let anchor = anchorAt(anchors, anchorPaths[i++])
    const keyCount = anchorPaths[i++] as number
    for (let j = 0; j < keyCount; j++) {
      const key = anchorPaths[i++]
      // an inherited key such as `__proto__` would let the patches write outside the tree
      if (!Object.hasOwn(anchor, key)) {
        throw new TypeError(`Invalid anchor path key: ${String(key)}`)
      }
      anchor = anchor[key]
    }
    anchors.push(anchor)
  }
  // special values first, so a replacement such as an invalid Date's `[NaN]` is complete
  // before its builtin is created
  for (let i = 0; i < patches.length; i += 3) {
    const value = patches[i + 2]
    if (typeof value === 'string') {
      setOwn(anchorAt(anchors, patches[i]), patches[i + 1], BigInt(value))
    } else if (value < 0) {
      const special = SPECIAL_VALUES[value]
      if (special === undefined && value !== UNDEFINED) {
        throw new TypeError(`Invalid special value: ${value}`)
      }
      setOwn(anchorAt(anchors, patches[i]), patches[i + 1], special)
    }
  }
  // create each builtin from its replacement and put it in place of the replacement
  const built = new Map<number, any>()
  for (let i = 0; i < builtins.length; i += 4) {
    const replacement = anchorAt(anchors, builtins[i + 3])
    // the encoder never repeats a replacement, and each repeat would fill it again
    if (built.has(builtins[i + 3] as number)) {
      throw new TypeError(`Duplicate builtin replacement: ${builtins[i + 3]}`)
    }
    const object = createBuiltin(builtins[i + 2] as BuiltinType, replacement)
    built.set(builtins[i + 3] as number, object)
    setOwn(anchorAt(anchors, builtins[i]), builtins[i + 1], object)
  }
  // references point at the built object where there is one, else at the anchor itself
  for (let i = 0; i < patches.length; i += 3) {
    const value = patches[i + 2]
    if (typeof value === 'number' && value >= 0) {
      setOwn(
        anchorAt(anchors, patches[i]),
        patches[i + 1],
        built.get(value) ?? anchorAt(anchors, value),
      )
    }
  }
  // Map, Set and Error are filled last, when their contents are complete
  for (let i = 0; i < builtins.length; i += 4) {
    fillBuiltin(
      builtins[i + 2] as BuiltinType,
      built.get(builtins[i + 3] as number),
      anchorAt(anchors, builtins[i + 3]),
    )
  }
  return holder['']
}

function encodeBuiltin(value: object): [BuiltinType, object] | undefined {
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
        setOwn(replacement, key, Reflect.get(error, key))
      }
      if ('cause' in error) {
        replacement.cause = error.cause
      }
      return ['Error', replacement]
    }
  }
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
    default:
      throw new TypeError(`Invalid builtin type: ${String(type)}`)
  }
}

function anchorAt(anchors: unknown[], n: unknown): any {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= anchors.length) {
    throw new TypeError(`Invalid anchor: ${String(n)}`)
  }
  return anchors[n]
}

function fillBuiltin(type: BuiltinType, object: any, replacement: any): void {
  if ((type === 'Map' || type === 'Set') && !Array.isArray(replacement)) {
    throw new TypeError(`Invalid ${type} replacement`)
  }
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
      // the prototype already gives this name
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

function setOwn(object: Container, key: Key, value: unknown): void {
  if (typeof key !== 'string' && typeof key !== 'number') {
    throw new TypeError('Invalid key')
  }
  // assigning `__proto__` would change the prototype instead of adding the key
  if (key === '__proto__') {
    Object.defineProperty(object, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  } else {
    object[key] = value
  }
}

function isObject(value: unknown): value is Container {
  return typeof value === 'object' && value !== null
}
