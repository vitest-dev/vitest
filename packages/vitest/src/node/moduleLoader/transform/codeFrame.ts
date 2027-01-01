const MAX_FRAME_LINE_LENGTH = 120

// the code frame of Vite for one position
export function generateCodeFrame(code: string, offset: number): string {
  const lines = code.split(/\r?\n/)
  const position = getPosition(code, offset)
  const errorIndex = position.line - 1
  const width = Math.max(3, String(position.line).length + 1)
  const frame: string[] = []
  for (
    let index = Math.max(0, errorIndex - 2);
    index <= Math.min(lines.length - 1, errorIndex + 2);
    index++
  ) {
    let line = lines[index]
    let pad = position.column
    if (line.length > MAX_FRAME_LINE_LENGTH) {
      const start =
        index === errorIndex ? Math.max(0, pad - Math.floor(MAX_FRAME_LINE_LENGTH / 2)) : 0
      pad = pad - start + (start > 0 ? 3 : 0)
      const prefix = start > 0 ? '...' : ''
      const suffix = line.length - start > MAX_FRAME_LINE_LENGTH ? '...' : ''
      line =
        prefix +
        line.slice(start, start + MAX_FRAME_LINE_LENGTH - prefix.length - suffix.length) +
        suffix
    }
    frame.push(`${index + 1}${' '.repeat(width - String(index + 1).length)}|  ${line}`)
    if (index === errorIndex) {
      frame.push(`${' '.repeat(width)}|  ${' '.repeat(pad)}^`)
    }
  }
  return frame.join('\n')
}

export function getPosition(code: string, offset: number): { line: number; column: number } {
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
