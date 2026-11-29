// the linker evaluates static imports before the module, so their `await` is
// replaced with spaces and the positions in the source map stay the same
export function removeImportAwaits(code: string, offsets: number[]): string {
  let result = ''
  let last = 0
  for (const offset of offsets) {
    result += `${code.slice(last, offset)}     `
    last = offset + 5
  }
  return last === 0 ? code : result + code.slice(last)
}
