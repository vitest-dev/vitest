import { Buffer } from 'node:buffer'

let SOURCEMAPPING_URL = 'sourceMa'
SOURCEMAPPING_URL += 'ppingURL'

// the source map is stored after the code in the files that workers read,
// it is JSON without line breaks, so the last marker is always this one
const SOURCE_MAP_SEPARATOR = '\n//# vitestSourceMap='

// the metadata of the fs module cache is one line between the code and the source map
const CACHE_META_SEPARATOR = '\n//# vitestCache='

export function appendSourceMap(content: string, sourceMap: string | undefined): string {
  const escapedMap = sourceMap?.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return `${content}${SOURCE_MAP_SEPARATOR}${escapedMap ?? ''}`
}

export function appendCacheMeta(code: string, meta: string): string {
  return `${code}${CACHE_META_SEPARATOR}${meta}`
}

/**
 * The code that runs, without the source map and without the metadata of the fs module cache.
 */
export function splitSourceMap(content: string): { code: string; sourceMap: string | undefined } {
  const { code, sourceMap } = splitCachedModule(content)
  return { code, sourceMap }
}

export function splitCachedModule(content: string): {
  code: string
  sourceMap: string | undefined
  meta: string | undefined
} {
  const mapIndex = content.lastIndexOf(SOURCE_MAP_SEPARATOR)
  const end = mapIndex === -1 ? content.length : mapIndex
  const sourceMap =
    mapIndex === -1 ? undefined : content.slice(mapIndex + SOURCE_MAP_SEPARATOR.length) || undefined
  const metaIndex = content.lastIndexOf(CACHE_META_SEPARATOR, end)
  // the metadata has no line breaks, so it is the last line before the source map
  const lineEnd = metaIndex === -1 ? -1 : content.indexOf('\n', metaIndex + 1)
  if (metaIndex === -1 || (lineEnd !== -1 && lineEnd < end)) {
    return { code: content.slice(0, end), sourceMap, meta: undefined }
  }
  return {
    code: content.slice(0, metaIndex),
    sourceMap,
    meta: content.slice(metaIndex + CACHE_META_SEPARATOR.length, end),
  }
}

// debuggers read the source map from the comment in the compiled script
export function withInlineSourceMap<T extends object>(result: T): T {
  const { code, sourceMap } = result as { code?: string; sourceMap?: string }
  if (code == null || !sourceMap) {
    return result
  }
  return {
    ...result,
    code: `${code}\n//# ${SOURCEMAPPING_URL}=data:application/json;base64,${Buffer.from(sourceMap).toString('base64')}\n`,
  }
}
