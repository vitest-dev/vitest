import type { ESTree } from 'vite'
import * as vite from 'vite'
import { generateCodeFrame, getPosition } from './codeFrame'

interface ParseError {
  message: string
  start: number | undefined
}

export function parseModule(url: string, code: string): ESTree.Program {
  // Vite 7 has only the parser of Rollup
  if (!vite.parseSync) {
    try {
      return vite.parseAst(code)
    } catch (error) {
      throw createParseError(code, url, [toParseError(error)])
    }
  }
  const parsed = vite.parseSync(url, code, {
    lang: 'js',
    sourceType: 'module',
    preserveParens: false,
  })
  const errors = parsed.errors.filter((error) => error.severity === 'Error')
  if (errors.length) {
    throw createParseError(
      code,
      url,
      errors.map((error) => ({ message: error.message, start: error.labels[0]?.start })),
    )
  }
  return parsed.program
}

function toParseError(error: unknown): ParseError {
  if (typeof error !== 'object' || error === null) {
    return { message: String(error), start: undefined }
  }
  return {
    message: 'message' in error ? String(error.message) : String(error),
    start: 'pos' in error && typeof error.pos === 'number' ? error.pos : undefined,
  }
}

function createParseError(code: string, url: string, errors: ParseError[]): SyntaxError {
  const start = errors[0].start
  const position = start == null ? undefined : getPosition(code, start)
  const error = new SyntaxError(errors.map((error) => error.message).join('\n'))
  // the fields of Rollup errors, Vitest prints the file, `loc` and the code frame
  Object.assign(error, {
    code: 'PARSE_ERROR',
    id: url,
    loc: position && { file: url, ...position },
    frame: start == null ? undefined : generateCodeFrame(code, start),
  })
  return error
}
