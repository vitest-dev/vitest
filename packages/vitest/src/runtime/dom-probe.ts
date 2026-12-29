const DOM_PROBE_STATE_KEY = Symbol.for('vitest.dom-probe')

const DOM_PROBE_PHASE_IDLE = 0
export const DOM_PROBE_PHASE_SETUP = 1
export const DOM_PROBE_PHASE_IMPORT = 2
export const DOM_PROBE_PHASE_RUN = 3

export type DomProbePhase =
  | typeof DOM_PROBE_PHASE_IDLE
  | typeof DOM_PROBE_PHASE_SETUP
  | typeof DOM_PROBE_PHASE_IMPORT
  | typeof DOM_PROBE_PHASE_RUN

export interface DomProbeFileTarget {
  _domUsed?: boolean
  _domUsedInSetup?: boolean
}

export interface DomWindowLike {
  document?: unknown
  navigator?: unknown
  Node?: { prototype?: object }
  Storage?: { prototype?: object }
}

interface DomProbeState {
  enabled: boolean
  installed: boolean
  phase: DomProbePhase
  internalIgnoreDepth: number
  setupIgnoreDepth: number
  externalModule: boolean
  activeFile: DomProbeFileTarget | undefined
  nodeNavigatorProto: object | undefined
  patchedProtos: WeakMap<object, Set<string>>
  cleanups: Array<() => void>
}

type GlobalWithDomProbe = typeof globalThis & {
  [DOM_PROBE_STATE_KEY]?: DomProbeState
}

// Symbol on globalThis shares state across the index, runtime, and module-evaluator chunks.
const probeState: DomProbeState = ((globalThis as GlobalWithDomProbe)[DOM_PROBE_STATE_KEY] ??= {
  enabled: false,
  installed: false,
  phase: DOM_PROBE_PHASE_IDLE,
  internalIgnoreDepth: 0,
  setupIgnoreDepth: 0,
  externalModule: false,
  activeFile: undefined,
  nodeNavigatorProto: globalThis.Navigator?.prototype,
  patchedProtos: new WeakMap(),
  cleanups: [],
})

// Node 25+ defines Web Storage on globalThis, where localStorage is undefined without --localstorage-file.
export const FORCED_DOM_KEYS: ReadonlySet<string> = new Set([
  'localStorage',
  'sessionStorage',
  'Storage',
])

const TRACKED_DOCUMENT_MEMBERS = [
  'body',
  'head',
  'documentElement',
  'cookie',
  'title',
  'activeElement',
  'visibilityState',
  'createElement',
  'createElementNS',
  'createTextNode',
  'createComment',
  'createDocumentFragment',
  'createEvent',
  'createRange',
  'getElementById',
  'getElementsByTagName',
  'getElementsByClassName',
  'querySelector',
  'querySelectorAll',
]

const TRACKED_STORAGE_MEMBERS = ['getItem', 'setItem', 'removeItem', 'clear', 'key', 'length']

export function setDomProbeEnabled(enabled: boolean): void {
  probeState.enabled = enabled
}

export function isDomProbeEnabled(): boolean {
  return probeState.enabled
}

export function installDomProbe(): void {
  probeState.installed = true
}

export function uninstallDomProbe(): void {
  try {
    for (let i = probeState.cleanups.length - 1; i >= 0; i--) {
      probeState.cleanups[i]()
    }
  } finally {
    probeState.cleanups.length = 0
    probeState.installed = false
    probeState.phase = DOM_PROBE_PHASE_IDLE
    probeState.internalIgnoreDepth = 0
    probeState.setupIgnoreDepth = 0
    probeState.externalModule = false
    probeState.activeFile = undefined
  }
}

export function isDomProbeInstalled(): boolean {
  return probeState.installed
}

export function beginDomProbePhase(file: DomProbeFileTarget, phase: DomProbePhase): void {
  probeState.activeFile = file
  probeState.phase = phase
  probeState.internalIgnoreDepth = 0
  probeState.setupIgnoreDepth = 0
  probeState.externalModule = false
}

export function endDomProbePhase(): void {
  probeState.activeFile = undefined
  probeState.phase = DOM_PROBE_PHASE_IDLE
  probeState.internalIgnoreDepth = 0
  probeState.setupIgnoreDepth = 0
  probeState.externalModule = false
}

export function getDomProbeExternalModule(): boolean {
  return probeState.externalModule
}

export function setDomProbeExternalModule(isExternal: boolean): void {
  probeState.externalModule = isExternal
}

export function isNodeModulesId(id: string): boolean {
  return /[\\/]+node_modules[\\/]/.test(id)
}

export function withDomUsageIgnored<T>(fn: () => T): T {
  probeState.internalIgnoreDepth++
  try {
    return fn()
  } finally {
    if (probeState.internalIgnoreDepth > 0) {
      probeState.internalIgnoreDepth--
    }
  }
}

export function recordDomAccess(): void {
  const file = probeState.activeFile
  if (!file || typeof file._domUsed !== 'boolean' || probeState.internalIgnoreDepth > 0) {
    return
  }
  if (probeState.setupIgnoreDepth > 0 || probeState.phase === DOM_PROBE_PHASE_SETUP) {
    file._domUsedInSetup = true
    return
  }
  if (file._domUsed || probeState.externalModule) {
    return
  }
  if (probeState.phase === DOM_PROBE_PHASE_RUN || probeState.phase === DOM_PROBE_PHASE_IMPORT) {
    file._domUsed = true
  }
}

function exitSetupIgnore(): void {
  if (probeState.setupIgnoreDepth > 0) {
    probeState.setupIgnoreDepth--
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  )
}

function wrapSetupIgnored<T extends Function>(fn: T, wrapReturnedFn = false): T {
  const wrapped = function (this: unknown, ...args: unknown[]) {
    probeState.setupIgnoreDepth++
    let isAsync = false
    try {
      const result = fn.apply(this, args)
      if (isThenable(result)) {
        isAsync = true
        return Promise.resolve(result).then(
          (value) => {
            exitSetupIgnore()
            return wrapReturnedFn && typeof value === 'function' ? wrapSetupIgnored(value) : value
          },
          (error) => {
            exitSetupIgnore()
            throw error
          },
        )
      }
      return wrapReturnedFn && typeof result === 'function' ? wrapSetupIgnored(result) : result
    } finally {
      if (!isAsync) {
        exitSetupIgnore()
      }
    }
  }
  return wrapped as unknown as T
}

export function wrapSetupHook<T extends Function>(fn: T): T {
  if (!probeState.installed || probeState.phase !== DOM_PROBE_PHASE_SETUP) {
    return fn
  }
  return wrapSetupIgnored(fn, true)
}

export function wrapSetupAroundHook<T extends Function>(fn: T): T {
  if (!probeState.installed || probeState.phase !== DOM_PROBE_PHASE_SETUP) {
    return fn
  }
  const outer = wrapSetupIgnored(fn)
  const wrapped = function (this: unknown, runInner: Function, ...rest: unknown[]) {
    const trackedInner = function (this: unknown, ...innerArgs: unknown[]) {
      exitSetupIgnore()
      let isAsync = false
      try {
        const result = runInner.apply(this, innerArgs)
        if (isThenable(result)) {
          isAsync = true
          return Promise.resolve(result).then(
            (value) => {
              probeState.setupIgnoreDepth++
              return value
            },
            (error) => {
              probeState.setupIgnoreDepth++
              throw error
            },
          )
        }
        return result
      } finally {
        if (!isAsync) {
          probeState.setupIgnoreDepth++
        }
      }
    }
    return outer.call(this, trackedInner, ...rest)
  }
  return wrapped as unknown as T
}

function copyFnMetadata(target: Function, source: Function): void {
  const lengthDesc = Object.getOwnPropertyDescriptor(source, 'length')
  const nameDesc = Object.getOwnPropertyDescriptor(source, 'name')
  if (lengthDesc) {
    Object.defineProperty(target, 'length', lengthDesc)
  }
  if (nameDesc) {
    Object.defineProperty(target, 'name', nameDesc)
  }
}

function patchPrototypeMember(proto: object, name: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(proto, name)
  if (!desc || !desc.configurable) {
    return false
  }
  let patchedSet = probeState.patchedProtos.get(proto)
  if (!patchedSet) {
    patchedSet = new Set()
    probeState.patchedProtos.set(proto, patchedSet)
  }
  if (patchedSet.has(name)) {
    return true
  }
  if (typeof desc.value === 'function') {
    const original = desc.value
    const wrapped = function (this: unknown, ...args: unknown[]) {
      recordDomAccess()
      return original.apply(this, args)
    }
    copyFnMetadata(wrapped, original)
    Object.defineProperty(proto, name, { ...desc, value: wrapped })
  } else if (desc.get || desc.set) {
    const origGet = desc.get
    const origSet = desc.set
    const get = origGet
      ? function (this: unknown) {
          recordDomAccess()
          return origGet.call(this)
        }
      : undefined
    const set = origSet
      ? function (this: unknown, v: unknown) {
          recordDomAccess()
          return origSet.call(this, v)
        }
      : undefined
    if (get && origGet) {
      copyFnMetadata(get, origGet)
    }
    if (set && origSet) {
      copyFnMetadata(set, origSet)
    }
    Object.defineProperty(proto, name, { ...desc, get, set })
  } else {
    return false
  }
  const trackedSet = patchedSet
  trackedSet.add(name)
  probeState.cleanups.push(() => {
    trackedSet.delete(name)
    Reflect.defineProperty(proto, name, desc)
  })
  return true
}

// Catches DOM calls made through references that setupFiles cached during module load.
export function instrumentDomWindow(win: DomWindowLike | null | undefined): void {
  const doc = win?.document
  if (doc && typeof doc === 'object') {
    const stopProto = win.Node?.prototype ?? Object.prototype
    for (const member of TRACKED_DOCUMENT_MEMBERS) {
      let proto: object | null = Object.getPrototypeOf(doc)
      while (proto && proto !== stopProto && proto !== Object.prototype) {
        if (patchPrototypeMember(proto, member)) {
          break
        }
        proto = Object.getPrototypeOf(proto)
      }
    }
  }
  const storageProto = win?.Storage?.prototype
  if (storageProto) {
    for (const member of TRACKED_STORAGE_MEMBERS) {
      patchPrototypeMember(storageProto, member)
    }
  }
  const nav = win?.navigator
  if (nav && typeof nav === 'object') {
    const nodeNavProto = probeState.nodeNavigatorProto
    let proto: object | null = Object.getPrototypeOf(nav)
    while (proto && proto !== Object.prototype) {
      for (const member of Object.getOwnPropertyNames(proto)) {
        if (member !== 'constructor' && (!nodeNavProto || !(member in nodeNavProto))) {
          patchPrototypeMember(proto, member)
        }
      }
      proto = Object.getPrototypeOf(proto)
    }
  }
}
