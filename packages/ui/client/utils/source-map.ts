import type { EncodedSourceMap } from '@jridgewell/trace-mapping'
import { decodedMappings, TraceMap } from '@jridgewell/trace-mapping'

export type ModuleSourceMap = Pick<
  EncodedSourceMap,
  'sources' | 'sourcesContent' | 'names' | 'mappings'
>

export interface MappedSpan {
  line: number
  start: number
  end: number
  index: number
}

export interface MappedFile {
  text: string
  lines: string[]
  spans: MappedSpan[][]
}

interface Mapping {
  source: number
  original: MappedSpan
  generated: MappedSpan
  name?: string
}

function mappedFile(text: string): MappedFile {
  return { text, lines: text.split(/\r\n?|\n/), spans: [] }
}

export function buildSourceMap(map: ModuleSourceMap, source: string, code: string) {
  const generated = mappedFile(code)
  const originals = map.sources.map((_, i) =>
    mappedFile(map.sourcesContent?.[i] ?? (map.sources.length === 1 ? source : '')),
  )
  const mappings: Mapping[] = []
  const decoded = decodedMappings(new TraceMap({ ...map, version: 3 }))
  for (const [line, segments] of decoded.entries()) {
    const length = generated.lines[line]?.length
    if (!length) {
      continue
    }
    for (const [i, segment] of segments.entries()) {
      // Unmapped segments still end the preceding generated range.
      if (segment.length === 1) {
        continue
      }
      const [start, file, originalLine, column, name] = segment
      const end = Math.min(segments[i + 1]?.[0] ?? length, length)
      const original = originals[file]
      const originalLength = original?.lines[originalLine]?.length
      if (!originalLength || start < 0 || start >= end || column < 0 || column >= originalLength) {
        continue
      }
      const index = mappings.length
      const from = { line: originalLine, start: column, end: originalLength, index }
      const to = { line, start, end, index }
      const sourceLine = (original.spans[originalLine] ??= [])
      const generatedLine = (generated.spans[line] ??= [])
      sourceLine.push(from)
      generatedLine.push(to)
      mappings.push({
        source: file,
        original: from,
        generated: to,
        name: name == null ? undefined : map.names?.[name],
      })
    }
  }

  // Source positions can be reordered or shared by several generated ranges.
  for (const file of originals) {
    file.spans.forEach((spans) => {
      spans.sort((a, b) => a.start - b.start)
      let count = 0
      for (const span of spans) {
        const previous = spans[count - 1]
        if (previous?.start === span.start) {
          mappings[span.index].original = previous
          continue
        }
        if (previous) {
          previous.end = span.start
        }
        spans[count++] = span
      }
      spans.length = count
    })
  }
  return { originals, generated, mappings }
}
