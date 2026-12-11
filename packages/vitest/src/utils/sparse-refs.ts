// JSON with references, for values that have cycles or shared objects.
//
// Encoded text is `[tree]` when the value is a tree, otherwise `[tree, anchors, holes]`.
// - tree: plain JSON of the value, where every object seen a second time is written as `0`.
// - anchors: objects the decoder needs to find, as a flat list of
//   `parentAnchor, keyCount, ...keys` (a path from an earlier anchor).
//   Anchor 0 is a holder `{ '': tree }`.
// - holes: flat `containerAnchor, key, targetAnchor` triples.
//
// Other values follow `JSON.stringify`: `toJSON` is called, `undefined` and functions are dropped.

type Key = string | number
type Container = Record<Key, unknown>

const PLACEHOLDER = 0
const CANNOT_MUTATE = Symbol('cannot mutate')

/**
 * @param opaque objects written by `JSON.stringify` without looking for references inside them
 */
export function stringifyWithRefs(value: unknown, opaque?: ReadonlySet<unknown>): string {
  try {
    return encode(value, true, opaque)
  } catch (error) {
    if (error === CANNOT_MUTATE) {
      return encode(value, false, opaque)
    }
    throw error
  }
}

export function reviveRefs(parsed: [tree: unknown, anchors?: Key[], holes?: Key[]]): unknown {
  const [tree, a, h] = parsed
  if (!a || !h) {
    return tree
  }
  const holder: Container = { '': tree }
  const anchors: unknown[] = [holder]
  for (let i = 0; i < a.length;) {
    let o = anchors[a[i++] as number]
    const n = a[i++] as number
    for (let j = 0; j < n; j++) {
      o = (o as Container)[a[i++]]
    }
    anchors.push(o)
  }
  for (let i = 0; i < h.length; i += 3) {
    ;(anchors[h[i] as number] as Container)[h[i + 1]] = anchors[h[i + 2] as number]
  }
  return holder['']
}

function isObject(value: unknown): value is Container {
  return typeof value === 'object' && value !== null
}

// `mutate` writes substitutes into the input and restores it afterwards,
// otherwise `JSON.stringify` gets a replacer that looks them up
function encode(value: unknown, mutate: boolean, opaque: ReadonlySet<unknown> | undefined): string {
  const holder: Container = { '': value }
  const ids = new Map<unknown, number>([[holder, 0]])
  const parentOf = [-1]
  const keyOf: Key[] = ['']
  const holeContainers: number[] = []
  const holeKeys: Key[] = []
  const holeTargets: number[] = []
  const restores: [Container, Key, unknown][] = []
  const substitutes = new Map<Container, Map<string, unknown>>()

  function substitute(container: Container, key: Key, next: unknown) {
    if (mutate) {
      const descriptor = Object.getOwnPropertyDescriptor(container, key)
      if (descriptor?.writable !== true) {
        throw CANNOT_MUTATE
      }
      restores.push([container, key, container[key]])
      container[key] = next
    } else {
      let map = substitutes.get(container)
      if (!map) {
        map = new Map()
        substitutes.set(container, map)
      }
      map.set(String(key), next)
    }
  }

  function visit(container: Container, containerId: number, key: Key) {
    const value = container[key]
    if (!isObject(value) || opaque?.has(value)) {
      return
    }
    let v = value
    if (typeof v.toJSON === 'function') {
      const next: unknown = v.toJSON(String(key))
      if (next !== v) {
        if (!isObject(next)) {
          return
        }
        substitute(container, key, next)
        v = next
      }
    }
    const seen = ids.get(v)
    if (seen !== undefined) {
      holeContainers.push(containerId)
      holeKeys.push(key)
      holeTargets.push(seen)
      substitute(container, key, PLACEHOLDER)
      return
    }
    const id = parentOf.length
    ids.set(v, id)
    parentOf.push(containerId)
    keyOf.push(key)
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        visit(v, id, i)
      }
    } else {
      const keys = Object.keys(v)
      for (let i = 0; i < keys.length; i++) {
        visit(v, id, keys[i])
      }
    }
  }

  try {
    visit(holder, 0, '')
    let tree: string | undefined
    if (mutate || substitutes.size === 0) {
      tree = JSON.stringify(holder[''])
    } else {
      const root = substitutes.get(holder)?.get('') ?? holder['']
      tree = JSON.stringify(root, function (this: Container, key, value) {
        const map = substitutes.get(this)
        return map?.has(key) ? map.get(key) : value
      })
    }
    if (tree === undefined) {
      return '[]'
    }
    if (holeKeys.length === 0) {
      return `[${tree}]`
    }
    // ids are in visit order, so an anchor's ancestors are numbered before it
    const isAnchor = new Uint8Array(parentOf.length)
    isAnchor[0] = 1
    for (let i = 0; i < holeKeys.length; i++) {
      isAnchor[holeContainers[i]] = 1
      isAnchor[holeTargets[i]] = 1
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
    const holes: Key[] = []
    for (let i = 0; i < holeKeys.length; i++) {
      holes.push(anchorOf[holeContainers[i]], holeKeys[i], anchorOf[holeTargets[i]])
    }
    return `[${tree},${JSON.stringify(anchors)},${JSON.stringify(holes)}]`
  } finally {
    for (let i = restores.length - 1; i >= 0; i--) {
      const [container, key, original] = restores[i]
      container[key] = original
    }
  }
}
