import type { RandomSource } from '@vitest/utils/random-source'
import { recordRandomCall } from '@vitest/utils/random-tape'

type Callback<T> = (error: Error | null, value: T) => void
type FillTarget =
  | ArrayBuffer
  | SharedArrayBuffer
  | (ArrayBufferView & { BYTES_PER_ELEMENT?: number })

// the parts of `node:crypto` that the fake replaces
interface NodeCryptoRandom {
  randomBytes: (size: number, callback?: Callback<Uint8Array>) => Uint8Array | undefined
  randomFill: (
    buffer: FillTarget,
    offset?: number | Callback<FillTarget>,
    size?: number | Callback<FillTarget>,
    callback?: Callback<FillTarget>,
  ) => void
  randomFillSync: (buffer: FillTarget, offset?: number, size?: number) => FillTarget
  randomInt: (
    min: number,
    max?: number | Callback<number>,
    callback?: Callback<number>,
  ) => number | undefined
  randomUUID: (options?: unknown) => string
  webcrypto?: Crypto
}

interface VitestRequired {
  crypto: NodeCryptoRandom
  syncBuiltinESMExports: () => void
}

const UINT32_RANGE = 2 ** 32
const NO_ARGS: readonly unknown[] = []
// the limit of `randomInt` in Node.js
const RAND_MAX = 0xffff_ffff_ffff

// The real functions of the crypto of jsdom call `node:crypto`. These calls are part of a fake call,
// so they run the real functions and take no values.
let realCalls = 0

function callReal<T>(call: () => T): T {
  realCalls++
  try {
    return call()
  } finally {
    realCalls--
  }
}

// `getSource` returns no source for code that must get the real values, for example a concurrent
// test without the fakes while another test has them
export class FakeRandom {
  private restores: (() => void)[] | undefined

  constructor(
    private global: typeof globalThis,
    private getSource: () => RandomSource | undefined,
  ) {}

  useFakeRandom(): void {
    this.useRealRandom()
    this.restores = []
    try {
      this.replaceRandomFunctions(this.restores)
    } catch (error) {
      // for example, a frozen `crypto` throws after `Math.random` is replaced
      this.useRealRandom()
      throw error
    }
  }

  private replaceRandomFunctions(restores: (() => void)[]): void {
    const getSource = this.getSource
    const { random } = this.global.Math

    replaceProperty(
      this.global.Math,
      'random',
      () => {
        const source = getSource()
        return source ? recordRandomCall(source, 'Math.random', NO_ARGS, source.float) : random()
      },
      restores,
    )

    const crypto = this.global.crypto
    if (crypto) {
      replaceWebCrypto(crypto, getSource, restores)
    }

    // @ts-expect-error not typed global
    const required: VitestRequired | undefined = this.global.__vitest_required__
    // only in Node.js
    if (required) {
      // runs after the other restores
      restores.push(() => required.syncBuiltinESMExports())
      // the global `crypto` of jsdom in the vm pools is not `webcrypto` of `node:crypto`
      const { webcrypto } = required.crypto
      if (webcrypto && webcrypto !== crypto) {
        replaceWebCrypto(webcrypto, getSource, restores)
      }
      const fakes = createNodeCryptoFakes(required.crypto, getSource)
      for (const [name, fake] of Object.entries(fakes)) {
        replaceProperty(required.crypto, name, fake, restores)
      }
      required.syncBuiltinESMExports()
    }
  }

  useRealRandom(): void {
    for (const restore of this.restores?.reverse() ?? []) {
      restore()
    }
    this.restores = undefined
  }

  isFakeRandom(): boolean {
    return this.restores !== undefined
  }
}

function replaceWebCrypto(
  crypto: Crypto,
  getSource: () => RandomSource | undefined,
  restores: (() => void)[],
): void {
  const { getRandomValues, randomUUID } = crypto
  // the real functions throw the errors for invalid arguments and for a call without `crypto`
  replaceProperty(
    crypto,
    'getRandomValues',
    function (this: Crypto, array: ArrayBufferView<ArrayBuffer>) {
      const source = realCalls ? undefined : getSource()
      if (!source) {
        return getRandomValues.call(this, array)
      }
      callReal(() => getRandomValues.call(this, array))
      return recordRandomCall(source, 'crypto.getRandomValues', [array], () =>
        fillBytes(array, source),
      )
    },
    restores,
  )
  // browsers have no `randomUUID` outside of secure contexts
  if (typeof randomUUID === 'function') {
    replaceProperty(
      crypto,
      'randomUUID',
      function (this: Crypto) {
        const source = realCalls ? undefined : getSource()
        if (!source) {
          return randomUUID.call(this)
        }
        callReal(() => randomUUID.call(this))
        return recordRandomCall(source, 'crypto.randomUUID', NO_ARGS, source.uuid)
      },
      restores,
    )
  }
}

// The fakes get the source first, because it can throw an error and a started callback cannot be
// stopped. Then the real functions throw the errors of Node.js for invalid arguments and
// run the callbacks. The values are taken in the call, not in the callback, so that the order of
// callbacks does not change them.
function createNodeCryptoFakes(
  real: NodeCryptoRandom,
  getSource: () => RandomSource | undefined,
): NodeCryptoRandom {
  const { randomBytes, randomFill, randomFillSync, randomInt, randomUUID } = real
  return {
    randomBytes(size, callback) {
      const source = realCalls ? undefined : getSource()
      if (!source) {
        return randomBytes(size, callback)
      }
      if (typeof callback !== 'function') {
        const buffer = randomBytes(size, callback)
        return (
          buffer && recordRandomCall(source, 'randomBytes', [size], () => fillBytes(buffer, source))
        )
      }
      let bytes: Uint8Array | undefined
      randomBytes(size, (error, buffer) => {
        if (!error && bytes) {
          buffer.set(bytes)
        }
        callback(error, buffer)
      })
      // with a size of 0, the callback ran before this line
      bytes = recordRandomCall(source, 'randomBytes', [size], () => source.bytes(size >>> 0))
    },

    randomFillSync(buffer, offset, size) {
      const source = realCalls ? undefined : getSource()
      if (!source) {
        return randomFillSync(buffer, offset, size)
      }
      randomFillSync(buffer, offset, size)
      const range = getByteRange(buffer, offset, size)
      return recordRandomCall(source, 'randomFillSync', [buffer, offset, size], () => {
        range.set(source.bytes(range.length))
        return buffer
      })
    },

    randomFill(buffer, offset, size, callback) {
      if (realCalls) {
        return randomFill(buffer, offset, size, callback)
      }
      const args = [buffer, offset, size].filter((arg) => typeof arg !== 'function')
      if (typeof offset === 'function') {
        callback = offset
        offset = 0
        size = undefined
      } else if (typeof size === 'function') {
        callback = size
        size = undefined
      }
      if (typeof callback !== 'function') {
        return randomFill(buffer, offset, size, callback)
      }
      const done = callback
      const source = getSource()
      if (!source) {
        return randomFill(buffer, offset, size, done)
      }
      let fill: (() => void) | undefined
      randomFill(buffer, offset, size, (error, result) => {
        if (!error) {
          fill?.()
        }
        done(error, result)
      })
      // with a size of 0, the callback ran before this line
      const range = getByteRange(buffer, offset, size)
      const bytes = recordRandomCall(source, 'randomFill', args, () => source.bytes(range.length))
      fill = () => range.set(bytes)
    },

    randomInt(min, max, callback) {
      const source = realCalls ? undefined : getSource()
      if (!source) {
        return randomInt(min, max, callback)
      }
      const minOmitted = max === undefined || typeof max === 'function'
      const done = minOmitted ? max : callback
      const low = minOmitted ? 0 : min
      const high = minOmitted ? min : max
      const read = () =>
        recordRandomCall(source, 'randomInt', minOmitted ? [min] : [min, max], () =>
          getInt(source, low, high),
        )
      if (typeof done !== 'function') {
        randomInt(min, max, callback)
        return read()
      }
      let value: number
      const report: Callback<number> = (error) => done(error, value)
      // the real function names `max` or `max - min` in its errors, as it was called
      if (minOmitted) {
        randomInt(min, report)
      } else {
        randomInt(min, max, report)
      }
      value = read()
    },

    randomUUID(options) {
      const source = realCalls ? undefined : getSource()
      if (!source) {
        return randomUUID(options)
      }
      if (options !== undefined) {
        randomUUID(options)
      }
      return recordRandomCall(source, 'randomUUID', [options], source.uuid)
    },
  }
}

function replaceProperty(
  target: object,
  key: string,
  value: unknown,
  restores: (() => void)[],
): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: descriptor?.enumerable ?? false,
  })
  restores.push(() => {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor)
    } else {
      Reflect.deleteProperty(target, key)
    }
  })
}

function fillBytes<T extends ArrayBufferView>(view: T, source: RandomSource): T {
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength).set(source.bytes(view.byteLength))
  return view
}

// the bytes that `randomFill` and `randomFillSync` fill: `offset` and `size` count items, not bytes
function getByteRange(buffer: FillTarget, offset = 0, size?: number): Uint8Array {
  const view = ArrayBuffer.isView(buffer) ? buffer : new Uint8Array(buffer)
  const itemSize = view.BYTES_PER_ELEMENT || 1
  const start = (offset * itemSize) >>> 0
  const length = size === undefined ? view.byteLength - start : (size * itemSize) >>> 0
  return new Uint8Array(view.buffer, view.byteOffset + start, length)
}

// as `randomInt` of Node.js: 48 random bits, without the values above the last full range
function getInt(source: RandomSource, min: number, max: number): number {
  const range = max - min
  const limit = RAND_MAX - (RAND_MAX % range)
  let value: number
  do {
    value = (source.uint32() >>> 16) * UINT32_RANGE + source.uint32()
  } while (value >= limit)
  return min + (value % range)
}
