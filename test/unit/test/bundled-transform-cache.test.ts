import { describe, expect, test } from 'vitest'
import { BundledTransformCache } from '../../../packages/vitest/src/node/environments/bundledTransformCache'

function createCache(maxPayloadsLength?: number) {
  const cache = new BundledTransformCache<string, string>(maxPayloadsLength)
  const transformed: string[] = []
  const transform = (key: string) => async () => {
    transformed.push(key)
    return `transformed ${key}`
  }
  return {
    cache,
    transformed,
    getChunk: (key: string, generation: number) => cache.getChunk(key, generation, transform(key)),
    getPayload: (key: string, length: number) => cache.getPayload(key, length, transform(key)),
  }
}

describe('chunks', () => {
  test('transforms a chunk once for concurrent and later requests', async () => {
    const { getChunk, transformed } = createCache()

    expect(await Promise.all([getChunk('a', 0), getChunk('a', 0)])).toEqual([
      'transformed a',
      'transformed a',
    ])
    await getChunk('a', 0)

    expect(transformed).toEqual(['a'])
  })

  test('keeps only the chunks that the latest builds use', async () => {
    const { getChunk, transformed } = createCache()
    await getChunk('used', 0)
    await getChunk('unused', 0)

    await getChunk('used', 1)
    await getChunk('used', 2)
    expect(transformed).toEqual(['used', 'unused'])

    await getChunk('unused', 2)
    expect(transformed).toEqual(['used', 'unused', 'unused'])
  })

  test('transforms a deleted chunk again', async () => {
    const { cache, getChunk, transformed } = createCache()
    await getChunk('a', 0)
    cache.deleteChunk('a')
    await getChunk('a', 0)

    expect(transformed).toEqual(['a', 'a'])
  })

  test('does not keep errors', async () => {
    const { cache, getChunk } = createCache()
    const failed = cache.getChunk('a', 0, () => Promise.reject(new Error('failed')))

    await expect(failed).rejects.toThrow('failed')
    await expect(getChunk('a', 0)).resolves.toBe('transformed a')
  })
})

describe('payloads', () => {
  test('removes the least recently used payloads', async () => {
    const { getPayload, transformed } = createCache(10)
    await getPayload('a', 4)
    await getPayload('b', 4)
    await getPayload('a', 4)
    await getPayload('c', 4)
    expect(transformed).toEqual(['a', 'b', 'c'])

    await getPayload('a', 4)
    expect(transformed).toEqual(['a', 'b', 'c'])

    await getPayload('b', 4)
    expect(transformed).toEqual(['a', 'b', 'c', 'b'])
  })

  test('does not keep a payload that is larger than the limit', async () => {
    const { getPayload, transformed } = createCache(10)

    expect(await getPayload('a', 11)).toBe('transformed a')
    await getPayload('a', 11)

    expect(transformed).toEqual(['a', 'a'])
  })

  test('does not keep errors', async () => {
    const { cache, getPayload } = createCache()
    const failed = cache.getPayload('a', 1, () => Promise.reject(new Error('failed')))

    await expect(failed).rejects.toThrow('failed')
    await expect(getPayload('a', 1)).resolves.toBe('transformed a')
  })
})
