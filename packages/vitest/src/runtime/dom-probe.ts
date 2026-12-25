const DOM_PROBE_STATE_KEY = Symbol.for('vitest.dom-probe')
const DOM_PROBE_PATCHED_KEY = Symbol.for('vitest.dom-probe.patched')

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
}

interface DomProbeState {
  installed: boolean
  phase: DomProbePhase
  ignoreDepth: number
  externalModule: boolean
  activeFile: DomProbeFileTarget | undefined
}

// Symbol on globalThis shares state across the index, runtime, and module-evaluator chunks.
const probeState: DomProbeState = ((globalThis as any)[DOM_PROBE_STATE_KEY] ??= {
  installed: false,
  phase: DOM_PROBE_PHASE_IDLE,
  ignoreDepth: 0,
  externalModule: false,
  activeFile: undefined,
})

// Node 22.12+ and 25+ expose experimental webstorage getters that fail without --localstorage-file.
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
  'activeElement',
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

const TRACKED_STORAGE_METHODS = ['getItem', 'setItem', 'removeItem', 'clear']

export function installDomProbe(): void {
  probeState.installed = true
}

export function uninstallDomProbe(): void {
  probeState.installed = false
  probeState.phase = DOM_PROBE_PHASE_IDLE
  probeState.ignoreDepth = 0
  probeState.externalModule = false
  probeState.activeFile = undefined
}

export function isDomProbeInstalled(): boolean {
  return probeState.installed
}

export function beginDomProbePhase(file: DomProbeFileTarget, phase: DomProbePhase): void {
  probeState.activeFile = file
  probeState.phase = phase
}

export function endDomProbePhase(): void {
  probeState.activeFile = undefined
  probeState.phase = DOM_PROBE_PHASE_IDLE
}

export function getDomProbeExternalModule(): boolean {
  return probeState.externalModule
}

export function setDomProbeExternalModule(isExternal: boolean): void {
  probeState.externalModule = isExternal
}

export function isNodeModulesId(id: string): boolean {
  return id.includes('/node_modules/') || id.includes('\\node_modules\\')
}

function enterDomIgnore(): void {
  probeState.ignoreDepth++
}

function exitDomIgnore(): void {
  if (probeState.ignoreDepth > 0) {
    probeState.ignoreDepth--
  }
}

export function withDomUsageIgnored<T>(fn: () => T): T {
  probeState.ignoreDepth++
  try {
    return fn()
  } finally {
    if (probeState.ignoreDepth > 0) {
      probeState.ignoreDepth--
    }
  }
}

export function recordDomAccess(): void {
  const file = probeState.activeFile
  if (!file || file._domUsed || probeState.ignoreDepth > 0) {
    return
  }
  const phase = probeState.phase
  if (phase === DOM_PROBE_PHASE_RUN) {
    file._domUsed = true
  } else if (phase === DOM_PROBE_PHASE_IMPORT && !probeState.externalModule) {
    file._domUsed = true
  }
}

function wrapCleanupFn<T extends Function>(fn: T): T {
  const wrapped = function (this: unknown, ...args: unknown[]) {
    probeState.ignoreDepth++
    let isAsync = false
    try {
      const result = fn.apply(this, args)
      if (result != null && typeof (result as PromiseLike<unknown>).then === 'function') {
        isAsync = true
        return (result as Promise<unknown>).then(
          (value) => {
            exitDomIgnore()
            return value
          },
          (error) => {
            exitDomIgnore()
            throw error
          },
        )
      }
      return result
    } finally {
      if (!isAsync) {
        exitDomIgnore()
      }
    }
  }
  return wrapped as unknown as T
}

export function wrapSetupHook<T extends Function>(fn: T): T {
  if (!probeState.installed || probeState.phase !== DOM_PROBE_PHASE_SETUP) {
    return fn
  }
  const wrapped = function (this: unknown, ...args: unknown[]) {
    probeState.ignoreDepth++
    let isAsync = false
    try {
      const result = fn.apply(this, args)
      if (result != null && typeof (result as PromiseLike<unknown>).then === 'function') {
        isAsync = true
        return (result as Promise<unknown>).then(
          (value) => {
            exitDomIgnore()
            return typeof value === 'function' ? wrapCleanupFn(value) : value
          },
          (error) => {
            exitDomIgnore()
            throw error
          },
        )
      }
      return typeof result === 'function' ? wrapCleanupFn(result) : result
    } finally {
      if (!isAsync) {
        exitDomIgnore()
      }
    }
  }
  return wrapped as unknown as T
}

export function wrapSetupAroundHook<T extends Function>(fn: T): T {
  if (!probeState.installed || probeState.phase !== DOM_PROBE_PHASE_SETUP) {
    return fn
  }
  const outer = wrapCleanupFn(fn)
  const wrapped = function (this: unknown, runInner: Function, ...rest: unknown[]) {
    const trackedInner = function (this: unknown, ...innerArgs: unknown[]) {
      exitDomIgnore()
      let isAsync = false
      try {
        const result = runInner.apply(this, innerArgs)
        if (result != null && typeof (result as PromiseLike<unknown>).then === 'function') {
          isAsync = true
          return (result as Promise<unknown>).then(
            (value) => {
              enterDomIgnore()
              return value
            },
            (error) => {
              enterDomIgnore()
              throw error
            },
          )
        }
        return result
      } finally {
        if (!isAsync) {
          enterDomIgnore()
        }
      }
    }
    return outer.call(this, trackedInner, ...rest)
  }
  return wrapped as unknown as T
}

function patchPrototypeMember(proto: object, name: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(proto, name)
  if (!desc || !desc.configurable) {
    return false
  }
  let patchedSet: Set<string> | undefined = (proto as any)[DOM_PROBE_PATCHED_KEY]
  if (!patchedSet) {
    patchedSet = new Set<string>()
    Object.defineProperty(proto, DOM_PROBE_PATCHED_KEY, {
      value: patchedSet,
      enumerable: false,
      configurable: true,
    })
  }
  if (patchedSet.has(name)) {
    return true
  }
  if (typeof desc.value === 'function') {
    const original = desc.value
    Object.defineProperty(proto, name, {
      ...desc,
      value(this: unknown, ...args: unknown[]) {
        recordDomAccess()
        return original.apply(this, args)
      },
    })
    patchedSet.add(name)
    return true
  }
  if (desc.get || desc.set) {
    const origGet = desc.get
    const origSet = desc.set
    Object.defineProperty(proto, name, {
      ...desc,
      get: origGet
        ? function (this: unknown) {
            recordDomAccess()
            return origGet.call(this)
          }
        : undefined,
      set: origSet
        ? function (this: unknown, v: unknown) {
            recordDomAccess()
            return origSet.call(this, v)
          }
        : undefined,
    })
    patchedSet.add(name)
    return true
  }
  return false
}

// Catches DOM calls made through references that setupFiles cached during module load.
export function instrumentDomWindow(win: any): void {
  const doc = win?.document
  if (doc && typeof doc === 'object') {
    const stopProto = win.Node?.prototype ?? Object.prototype
    for (const member of TRACKED_DOCUMENT_MEMBERS) {
      let proto = Object.getPrototypeOf(doc)
      while (proto && proto !== stopProto && proto !== Object.prototype) {
        if (patchPrototypeMember(proto, member)) {
          break
        }
        proto = Object.getPrototypeOf(proto)
      }
    }
  }
  const storageProto = win?.Storage?.prototype
  if (storageProto && typeof storageProto === 'object') {
    for (const method of TRACKED_STORAGE_METHODS) {
      patchPrototypeMember(storageProto, method)
    }
  }
}
