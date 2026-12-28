export const lineSplitRE: RegExp = /\r?\n/

function splitLinesWithEndings(source: string): { text: string; nl: number }[] {
  const lines: { text: string; nl: number }[] = []
  let last = 0

  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\r') {
      const nl = source[i + 1] === '\n' ? 2 : 1
      lines.push({ text: source.slice(last, i), nl })
      i += nl - 1
      last = i + 1
    }
    else if (source[i] === '\n') {
      lines.push({ text: source.slice(last, i), nl: 1 })
      last = i + 1
    }
  }

  lines.push({ text: source.slice(last), nl: 0 })
  return lines
}

export function positionToOffset(source: string, lineNumber: number, columnNumber: number): number {
  const lines = splitLinesWithEndings(source)

  if (lineNumber > lines.length) {
    return source.length
  }

  let start = 0
  for (let i = 0; i < lineNumber - 1; i++) {
    start += lines[i].text.length + lines[i].nl
  }

  return start + columnNumber
}

export function offsetToLineNumber(source: string, offset: number): number {
  if (offset > source.length) {
    throw new Error(
      `offset is longer than source length! offset ${offset} > length ${source.length}`,
    )
  }

  const lines = splitLinesWithEndings(source)
  let counted = 0
  let line = 0

  for (; line < lines.length; line++) {
    const lineLength = lines[line].text.length + lines[line].nl
    if (counted + lineLength >= offset) {
      break
    }

    counted += lineLength
  }

  return line + 1
}
