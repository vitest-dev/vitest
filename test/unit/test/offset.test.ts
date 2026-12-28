import { offsetToLineNumber, positionToOffset } from '@vitest/utils/offset'
import { describe, expect, it } from 'vitest'

describe('positionToOffset', () => {
  it('handles LF line endings', () => {
    expect(positionToOffset('a\nb\ncd', 3, 1)).toBe(5)
  })

  it('handles CRLF line endings', () => {
    expect(positionToOffset('a\r\nb\r\ncd', 3, 1)).toBe(7)
  })

  it('handles mixed CRLF and LF line endings', () => {
    expect(positionToOffset('a\r\nb\ncd', 3, 1)).toBe(6)
  })

  it('handles mixed LF and CRLF line endings', () => {
    expect(positionToOffset('a\nb\r\ncd', 3, 1)).toBe(6)
  })

  it('accounts for multiple mixed line endings', () => {
    const source = 'abc\r\ndef\nghi\r\njkl\nmno'
    expect(positionToOffset(source, 5, 0)).toBe(source.indexOf('mno'))
  })

  it('handles the first line', () => {
    expect(positionToOffset('abc\ndef', 1, 2)).toBe(2)
  })

  it('handles an empty source', () => {
    expect(positionToOffset('', 1, 0)).toBe(0)
  })

  it('handles consecutive empty lines', () => {
    expect(positionToOffset('a\r\n\n\r\nb', 4, 0)).toBe(6)
  })

  it('handles a trailing newline', () => {
    expect(positionToOffset('abc\r\n', 2, 0)).toBe(5)
  })

  it('returns source length when the line is out of range', () => {
    expect(positionToOffset('abc\ndef', 10, 3)).toBe(7)
  })
})

describe('offsetToLineNumber', () => {
  it('handles LF line endings', () => {
    expect(offsetToLineNumber('a\nb\ncd', 5)).toBe(3)
  })

  it('handles CRLF line endings', () => {
    expect(offsetToLineNumber('a\r\nb\r\ncd', 7)).toBe(3)
  })

  it('handles mixed CRLF and LF line endings', () => {
    expect(offsetToLineNumber('a\r\nb\ncd', 6)).toBe(3)
  })

  it('handles mixed LF and CRLF line endings', () => {
    expect(offsetToLineNumber('a\nb\r\ncd', 6)).toBe(3)
  })

  it('accounts for multiple mixed line endings', () => {
    const source = 'abc\r\ndef\nghi\r\njkl\nmno'
    expect(offsetToLineNumber(source, source.indexOf('mno') + 1)).toBe(5)
  })

  it('handles offsets inside CRLF line endings', () => {
    expect(offsetToLineNumber('abc\r\ndef\r\nghi', 9)).toBe(2)
  })

  it('handles the first line', () => {
    expect(offsetToLineNumber('abc\ndef', 2)).toBe(1)
  })

  it('handles an empty source', () => {
    expect(offsetToLineNumber('', 0)).toBe(1)
  })

  it('handles consecutive empty lines', () => {
    expect(offsetToLineNumber('a\r\n\n\r\nbc', 7)).toBe(4)
  })

  it('preserves the existing LF boundary behavior', () => {
    expect(offsetToLineNumber('abc\ndef', 4)).toBe(1)
  })

  it('preserves the existing CRLF boundary behavior', () => {
    expect(offsetToLineNumber('abc\r\ndef', 5)).toBe(1)
  })

  it('handles an offset equal to the source length', () => {
    const source = 'abc\r\ndef\nghi'
    expect(offsetToLineNumber(source, source.length)).toBe(3)
  })

  it('throws when the offset exceeds the source length', () => {
    expect(() => offsetToLineNumber('abc', 4)).toThrow(
      'offset is longer than source length!',
    )
  })
})
