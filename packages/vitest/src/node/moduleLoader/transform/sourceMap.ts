import type MagicString from 'magic-string'
import type { TransformResult } from 'vite'
import type { TestCall } from '../../testCalls'
import remapping from '@jridgewell/remapping'
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import { basename } from 'pathe'

export function addOriginalLocations(
  tests: TestCall[],
  code: string,
  inMap: TransformResult['map'],
): void {
  // without a source map from the plugins, the code is the original code
  if (inMap && !('version' in inMap)) {
    return
  }
  const map = inMap ? new TraceMap(JSON.stringify(inMap)) : undefined
  const lineStarts = [0]
  for (let index = code.indexOf('\n'); index !== -1; index = code.indexOf('\n', index + 1)) {
    lineStarts.push(index + 1)
  }
  for (const test of tests) {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (lineStarts[middle] <= test.start) {
        low = middle
      } else {
        high = middle - 1
      }
    }
    const line = low + 1
    const column = test.start - lineStarts[low]
    if (!map) {
      test.location = { line, column: column + 1 }
      continue
    }
    const original = originalPositionFor(map, { line, column })
    if (original.line != null && original.column != null) {
      test.location = { line: original.line, column: original.column + 1 }
    }
  }
}

type SourceMap = Exclude<TransformResult['map'], null | { mappings: '' }>

function createSourceMap(
  url: string,
  mappings: string,
  names: string[],
  sources: (string | null)[],
  sourcesContent: (string | null)[] | null | undefined,
): SourceMap {
  return {
    version: 3,
    file: basename(url),
    mappings,
    names,
    sources: sources.map((source) => source ?? ''),
    sourcesContent: (sourcesContent ?? []).map((content) => content ?? ''),
    toString() {
      return JSON.stringify(this)
    },
    toUrl() {
      return `data:application/json;charset=utf-8;base64,${Buffer.from(this.toString()).toString('base64')}`
    },
  }
}

// the map from the code that the loader runs to the sources of the map of the plugins
export function createTransformMap(
  s: MagicString,
  code: string,
  url: string,
  inMap: TransformResult['map'],
): TransformResult['map'] {
  if (inMap?.mappings === '') {
    return inMap
  }
  const nextMap = s.generateMap({ hires: 'boundary' })
  nextMap.sources = [basename(url)]
  nextMap.sourcesContent = [code]
  if (inMap && 'sources' in inMap && inMap.sources.length && inMap.mappings) {
    const combined = remapping([nextMap.toString(), JSON.stringify(inMap)], () => null)
    return createSourceMap(
      url,
      typeof combined.mappings === 'string' ? combined.mappings : '',
      combined.names,
      combined.sources,
      combined.sourcesContent,
    )
  }
  return createSourceMap(
    url,
    nextMap.mappings,
    nextMap.names,
    nextMap.sources,
    nextMap.sourcesContent,
  )
}
