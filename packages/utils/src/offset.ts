export const lineSplitRE: RegExp = /\r?\n/

export function positionToOffset(source: string, lineNumber: number, columnNumber: number): number {
  let start = 0

  for (let i = 0; i < lineNumber - 1; i++) {
    const newLineIndex = source.indexOf('\n', start)
    if (newLineIndex === -1) {
      return source.length
    }
    start = newLineIndex + 1
  }

  return start + columnNumber
}

export function offsetToLineNumber(source: string, offset: number): number {
  if (offset > source.length) {
    throw new Error(
      `offset is longer than source length! offset ${offset} > length ${source.length}`,
    )
  }

  const lines = source.split(/\n/)
  let counted = 0
  let line = 0
  for (; line < lines.length; line++) {
    const lineLength = lines[line].length + 1
    if (counted + lineLength >= offset) {
      break
    }

    counted += lineLength
  }
  return line + 1
}
