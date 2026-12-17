import type { RandomTapeStream } from './random-tape'

const TAPE_VERSION = 1

let encoder: TextEncoder | undefined

export function encodeRandomTape(streams: readonly RandomTapeStream[]): string {
  const bytes: number[] = [TAPE_VERSION]
  writeVarint(bytes, streams.length)
  for (const { path, values, length = values.length } of streams) {
    writeVarint(bytes, path.length)
    for (const label of path) {
      const encoded = (encoder ??= new TextEncoder()).encode(label)
      writeVarint(bytes, encoded.length)
      bytes.push(...encoded)
    }
    writeVarint(bytes, length)
    writeVarint(bytes, values.length)
    for (const value of values) {
      writeVarint(bytes, value)
    }
  }
  // the steps of the draws follow the streams, so a tape without steps ends after the streams
  const steps = streams.flatMap((stream, index) => {
    const draws = stream.steps ?? []
    let end = draws.length
    while (end > 0 && !draws[end - 1].length) {
      end--
    }
    return end ? [{ index, draws: draws.slice(0, end) }] : []
  })
  if (steps.length) {
    writeVarint(bytes, steps.length)
    for (const { index, draws } of steps) {
      writeVarint(bytes, index)
      writeVarint(bytes, draws.length)
      for (const draw of draws) {
        writeVarint(bytes, draw.length)
        for (const step of draw) {
          writeVarint(bytes, step)
        }
      }
    }
  }
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// `null` if the text is not a valid tape
export function decodeRandomTape(text: string): RandomTapeStream[] | null {
  if (!/^[\w-]+$/.test(text)) {
    return null
  }
  let binary: string
  try {
    binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  } catch {
    return null
  }
  let offset = 0
  // -1 if the text ends in the middle of the value, or the value has more than 32 bits
  const readVarint = (): number => {
    let value = 0
    let factor = 1
    for (let i = 0; i < 5 && offset < binary.length; i++) {
      const byte = binary.charCodeAt(offset++)
      value += (byte & 0x7f) * factor
      if (byte < 0x80) {
        return value > 0xffff_ffff ? -1 : value
      }
      factor *= 128
    }
    return -1
  }
  if (readVarint() !== TAPE_VERSION) {
    return null
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const streams: RandomTapeStream[] = []
  const streamCount = readVarint()
  if (streamCount < 0) {
    return null
  }
  for (let i = 0; i < streamCount; i++) {
    const path: string[] = []
    const labelCount = readVarint()
    if (labelCount < 0) {
      return null
    }
    for (let j = 0; j < labelCount; j++) {
      const length = readVarint()
      if (length < 0 || offset + length > binary.length) {
        return null
      }
      const bytes = Uint8Array.from(binary.slice(offset, offset + length), (char) =>
        char.charCodeAt(0),
      )
      offset += length
      try {
        path.push(decoder.decode(bytes))
      } catch {
        return null
      }
    }
    const length = readVarint()
    const valueCount = readVarint()
    if (length < 0 || valueCount < 0 || valueCount > length) {
      return null
    }
    const values: number[] = []
    for (let j = 0; j < valueCount; j++) {
      const value = readVarint()
      if (value < 0) {
        return null
      }
      values.push(value)
    }
    streams.push({ path, values, length })
  }
  if (offset < binary.length) {
    const count = readVarint()
    if (count < 1 || count > streams.length) {
      return null
    }
    let lastIndex = -1
    for (let i = 0; i < count; i++) {
      const index = readVarint()
      const drawCount = readVarint()
      if (index <= lastIndex || index >= streams.length || drawCount < 1) {
        return null
      }
      lastIndex = index
      const draws: number[][] = []
      for (let j = 0; j < drawCount; j++) {
        const stepCount = readVarint()
        if (stepCount < 0) {
          return null
        }
        const steps: number[] = []
        for (let k = 0; k < stepCount; k++) {
          const step = readVarint()
          if (step < 0) {
            return null
          }
          steps.push(step)
        }
        draws.push(steps)
      }
      streams[index].steps = draws
    }
  }
  return offset === binary.length ? streams : null
}

// 7 bits in each byte; the high bit marks that more bytes follow
function writeVarint(bytes: number[], value: number): void {
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80)
    value = Math.floor(value / 128)
  }
  bytes.push(value)
}
