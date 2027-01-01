import fs from 'node:fs'
import { DecodedMap, getOriginalPosition } from '@vitest/utils/source-map'
import { EXPORT_ALL, IMPORT } from './names'

const { readFileSync } = fs

// whitespace and comments have no group
const TOKEN_RE =
  /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(['"])((?:\\.|(?!\1)[^\\\n])*)\1|([\p{ID_Start}$_][\p{ID_Continue}$‌‍]*)|(\S)/uy

export type LinkProblem = 'missing' | 'ambiguous' | 'circular'

const messages: Record<LinkProblem, (specifier: string, name: string) => string> = {
  missing: (specifier, name) =>
    `The requested module '${specifier}' does not provide an export named '${name}'`,
  ambiguous: (specifier, name) =>
    `The requested module '${specifier}' contains conflicting star exports for name '${name}'`,
  circular: (specifier, name) => `Detected cycle while resolving name '${name}' in '${specifier}'`,
}

/**
 * Like the link errors of ES modules. With a location, the stack is only the import,
 * so the code frame shows it.
 */
export function createLinkError(
  specifier: string,
  name: string,
  problem: LinkProblem,
  location?: string,
): SyntaxError {
  const error = new SyntaxError(messages[problem](specifier, name))
  if (location) {
    error.stack = `${error.name}: ${error.message}\n    at ${location}`
  }
  return error
}

/**
 * The place in the original file of the import with the index `importIndex`: the imported name
 * in the line of the import, or the `*` of `export *` if `name` is `null`.
 */
export function findImportLocation(
  module: { code: string; sourceMap: string | undefined; file: string },
  importIndex: number,
  name: string | null,
): string | undefined {
  if (!module.sourceMap) {
    return undefined
  }
  const map = new DecodedMap(JSON.parse(module.sourceMap), module.file)
  // the transform keeps one call for each line of the import, see `moduleLoaderTransform`
  const call = new RegExp(`${name === null ? EXPORT_ALL : IMPORT}\\(${importIndex}[,)]`, 'g')
  let fallback: string | undefined
  for (const match of module.code.matchAll(call)) {
    // the transform replaces the declaration, so the start of the declaration is mapped
    const original = getOriginalPosition(map, getPosition(module.code, match.index))
    if (!original || original.line == null || !original.source) {
      continue
    }
    fallback ??= `${original.source}:${original.line}:${original.column + 1}`
    const source = readOriginal(map, original.source)
    const start =
      source === undefined ? undefined : getOffset(source, original.line, original.column)
    const entry =
      source === undefined || start === undefined ? undefined : findEntry(source, start, name)
    if (source !== undefined && entry !== undefined) {
      const position = getPosition(source, entry)
      return `${original.source}:${position.line}:${position.column + 1}`
    }
  }
  return fallback
}

// the printed code frame reads the file, the source map can have other code for it
function readOriginal(map: DecodedMap, source: string): string | undefined {
  try {
    return readFileSync(source, 'utf-8')
  } catch {
    const content = map.map.sourcesContent?.[map.resolvedSources.indexOf(source)]
    return typeof content === 'string' ? content : undefined
  }
}

// the offset of the imported name (or the `*`) in the declaration that starts at `start`
function findEntry(source: string, start: number, name: string | null): number | undefined {
  let keyword: string | undefined
  let first = true
  let inBraces = false
  let atSpecifier = false
  for (const token of tokenize(source, start)) {
    if (keyword === undefined) {
      if (token.identifier !== 'import' && token.identifier !== 'export') {
        return undefined
      }
      keyword = token.identifier
      continue
    }
    const isFirst = first
    first = false
    if (token.string !== undefined && !inBraces) {
      // the specifier ends the declaration
      return undefined
    }
    if (name === null) {
      if (token.punctuator === '*') {
        return token.start
      }
      continue
    }
    if (token.punctuator === '{') {
      inBraces = true
      atSpecifier = true
      continue
    }
    if (token.punctuator === '}') {
      inBraces = false
      continue
    }
    if (inBraces && token.punctuator === ',') {
      atSpecifier = true
      continue
    }
    if (inBraces && atSpecifier) {
      // `type` before a name in TypeScript
      if (token.identifier === 'type') {
        continue
      }
      atSpecifier = false
      if ((token.identifier ?? token.string) === name) {
        return token.start
      }
      continue
    }
    // `import name from` is the default export
    if (isFirst && keyword === 'import' && name === 'default' && token.identifier) {
      return token.start
    }
  }
  return undefined
}

interface Token {
  start: number
  identifier?: string
  string?: string
  punctuator?: string
}

function* tokenize(source: string, start: number): Generator<Token> {
  TOKEN_RE.lastIndex = start
  for (let match = TOKEN_RE.exec(source); match; match = TOKEN_RE.exec(source)) {
    if (match[2] !== undefined) {
      yield { start: match.index, string: match[2] }
    } else if (match[3] !== undefined) {
      yield { start: match.index, identifier: match[3] }
    } else if (match[4] !== undefined) {
      yield { start: match.index, punctuator: match[4] }
    }
  }
}

function getPosition(code: string, offset: number): { line: number; column: number } {
  let line = 1
  let lineStart = 0
  for (
    let index = code.indexOf('\n');
    index !== -1 && index < offset;
    index = code.indexOf('\n', index + 1)
  ) {
    line++
    lineStart = index + 1
  }
  return { line, column: offset - lineStart }
}

function getOffset(code: string, line: number, column: number): number | undefined {
  let offset = 0
  for (let current = 1; current < line; current++) {
    const index = code.indexOf('\n', offset)
    if (index === -1) {
      return undefined
    }
    offset = index + 1
  }
  return offset + column
}
