import type { ESTree } from 'vite'
import * as vite from 'vite'
import { generateCodeFrame, getPosition } from './codeFrame'

export function parseModule(url: string, code: string): ESTree.Program {
  const parsed = vite.parseSync(url, code, {
    lang: 'js',
    sourceType: 'module',
    preserveParens: false,
  })
  const errors = parsed.errors.filter((error) => error.severity === 'Error')
  if (errors.length) {
    throw createParseError(code, url, errors)
  }
  return parsed.program
}

function createParseError(
  code: string,
  url: string,
  errors: { message: string; labels: { start: number }[] }[],
): SyntaxError {
  const start = errors[0].labels[0]?.start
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
