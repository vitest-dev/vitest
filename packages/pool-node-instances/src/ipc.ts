// Serializes and deserializes Vitest messages with node:v8, using the same
// host-object tags as Node.js's 'advanced' child-process IPC channel: 0 for
// ArrayBufferView values, and 1 for other host objects such as process.env
// (copied as plain objects).
import { DefaultDeserializer, DefaultSerializer, Deserializer, Serializer } from 'node:v8'

// Saved when this module loads. In entry.cts, that happens before --import
// modules and tests run.
const uncurryThis = Function.prototype.bind.bind(Function.prototype.call) as <
  T,
  A extends unknown[],
  R,
>(
  fn: (this: T, ...args: A) => R,
) => (self: T, ...args: A) => R
const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array
const typedArrayBuffer = uncurryThis(
  Object.getOwnPropertyDescriptor(TypedArrayPrototype, 'buffer')!.get!,
) as (view: ArrayBufferView) => ArrayBufferLike
const typedArrayByteOffset = uncurryThis(
  Object.getOwnPropertyDescriptor(TypedArrayPrototype, 'byteOffset')!.get!,
) as (view: ArrayBufferView) => number
const typedArrayByteLength = uncurryThis(
  Object.getOwnPropertyDescriptor(TypedArrayPrototype, 'byteLength')!.get!,
) as (view: ArrayBufferView) => number
const dataViewBuffer = uncurryThis(
  Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')!.get!,
) as (view: DataView) => ArrayBufferLike
const dataViewByteOffset = uncurryThis(
  Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')!.get!,
) as (view: DataView) => number
const dataViewByteLength = uncurryThis(
  Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')!.get!,
) as (view: DataView) => number
const uint8Set = uncurryThis(Uint8Array.prototype.set)
const writeHeader = uncurryThis(Serializer.prototype.writeHeader)
const writeValue = uncurryThis(Serializer.prototype.writeValue)
const releaseBuffer = uncurryThis(Serializer.prototype.releaseBuffer)
const writeUint32 = uncurryThis(Serializer.prototype.writeUint32)
const defaultWriteHostObject = uncurryThis(
  Reflect.get(DefaultSerializer.prototype, '_writeHostObject') as (
    this: DefaultSerializer,
    object: object,
  ) => void,
)
const readHeader = uncurryThis(Deserializer.prototype.readHeader)
const readValue = uncurryThis(Deserializer.prototype.readValue) as (self: Deserializer) => unknown
const readUint32 = uncurryThis(Deserializer.prototype.readUint32)
const defaultReadHostObject = uncurryThis(
  Reflect.get(DefaultDeserializer.prototype, '_readHostObject') as (
    this: DefaultDeserializer,
  ) => unknown,
)
const NativeArrayBuffer = ArrayBuffer
const NativeUint8Array = Uint8Array
const NativeDataView = DataView
const { isView } = ArrayBuffer
const { isBuffer, from: bufferFrom } = Buffer
const { assign } = Object

class IpcSerializer extends DefaultSerializer {
  _writeHostObject(object: object): void {
    if (isView(object)) {
      writeUint32(this, 0)
      defaultWriteHostObject(this, object)
      return
    }
    writeUint32(this, 1)
    writeValue(this, assign({}, object))
  }
}

class IpcDeserializer extends DefaultDeserializer {
  _readHostObject(): unknown {
    if (readUint32(this) !== 0) {
      return readValue(this)
    }
    const value = defaultReadHostObject(this)
    if (!isView(value)) {
      return value
    }
    // DefaultDeserializer builds aligned views on the input buffer. In
    // entry.cts, the input buffer belongs to the host realm, so copy the view
    // bytes into an ArrayBuffer of this realm.
    const isDv = value instanceof NativeDataView
    const buffer = isDv ? dataViewBuffer(value) : typedArrayBuffer(value)
    if (buffer instanceof NativeArrayBuffer) {
      return value
    }
    const byteOffset = isDv ? dataViewByteOffset(value) : typedArrayByteOffset(value)
    const byteLength = isDv ? dataViewByteLength(value) : typedArrayByteLength(value)
    const copy = new NativeArrayBuffer(byteLength)
    uint8Set(new NativeUint8Array(copy), new NativeUint8Array(buffer, byteOffset, byteLength))
    if (isBuffer(value)) {
      return bufferFrom(copy)
    }
    if (isDv) {
      return new NativeDataView(copy)
    }
    if (value instanceof NativeUint8Array) {
      return new NativeUint8Array(copy)
    }
    const Ctor = value.constructor as new (buffer: ArrayBuffer) => ArrayBufferView
    return new Ctor(copy)
  }
}

export function serializeMessage(value: unknown): Uint8Array {
  const serializer = new IpcSerializer()
  writeHeader(serializer)
  writeValue(serializer, value)
  return releaseBuffer(serializer)
}

export function deserializeMessage(bytes: Uint8Array): unknown {
  const deserializer = new IpcDeserializer(bytes)
  readHeader(deserializer)
  return readValue(deserializer)
}
