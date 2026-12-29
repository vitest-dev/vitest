const MAX_PAYLOADS_LENGTH = 64 * 1024 * 1024

interface CachedPayload<T> {
  result: Promise<T>
  length: number
}

/**
 * Every worker requests the same chunks, but Vite transforms them again for each request.
 */
export class BundledTransformCache<Chunk, Payload> {
  private generation: number | undefined
  private chunks = new Map<string, Promise<Chunk>>()
  private previousChunks = new Map<string, Promise<Chunk>>()
  private payloads = new Map<string, CachedPayload<Payload>>()
  private payloadsLength = 0

  constructor(private maxPayloadsLength: number = MAX_PAYLOADS_LENGTH) {}

  /**
   * A new build keeps most of the chunks, so only those that
   * were not requested since the previous build are removed.
   */
  getChunk(
    key: string,
    generation: number | undefined,
    transform: () => Promise<Chunk>,
  ): Promise<Chunk> {
    if (generation !== this.generation) {
      this.generation = generation
      this.previousChunks = this.chunks
      this.chunks = new Map()
    }
    let result = this.chunks.get(key) ?? this.previousChunks.get(key)
    if (!result) {
      result = transform()
      result.catch(() => this.deleteChunk(key))
    }
    this.chunks.set(key, result)
    return result
  }

  deleteChunk(key: string): void {
    this.chunks.delete(key)
    this.previousChunks.delete(key)
  }

  /**
   * The number of payloads is not limited by the size of the bundle, the oldest ones are removed.
   */
  getPayload(key: string, length: number, transform: () => Promise<Payload>): Promise<Payload> {
    const cached = this.payloads.get(key)
    if (cached) {
      this.payloads.delete(key)
      this.payloads.set(key, cached)
      return cached.result
    }
    const result = transform()
    result.catch(() => this.deletePayload(key))
    this.payloads.set(key, { result, length })
    this.payloadsLength += length
    for (const oldKey of this.payloads.keys()) {
      if (this.payloadsLength <= this.maxPayloadsLength) {
        break
      }
      this.deletePayload(oldKey)
    }
    return result
  }

  private deletePayload(key: string): void {
    const cached = this.payloads.get(key)
    if (cached) {
      this.payloads.delete(key)
      this.payloadsLength -= cached.length
    }
  }
}
