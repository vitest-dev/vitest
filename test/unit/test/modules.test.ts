import { describe, expect, test } from 'vitest'
import { isBuiltin, toBuiltin } from '../../../packages/vitest/src/utils/modules'

describe('isBuiltin', () => {
  test('detects node builtins with and without the node: prefix', () => {
    expect(isBuiltin('fs')).toBe(true)
    expect(isBuiltin('node:fs')).toBe(true)
    expect(isBuiltin('nonexistent-builtin')).toBe(false)
  })

  test('bun is a runtime builtin, not a node builtin', () => {
    expect(isBuiltin('bun')).toBe(false)
    expect(isBuiltin('bun:sqlite')).toBe(false)
  })

  test.runIf(process.versions.bun)('detects bun builtins under Bun', () => {
    expect(isBuiltin('bun')).toBe(true)
    expect(isBuiltin('bun:sqlite')).toBe(true)
  })
})

describe('toBuiltin', () => {
  test('prefixes node builtins with the node: prefix', () => {
    expect(toBuiltin('fs')).toBe('node:fs')
    expect(toBuiltin('__vite-browser-external:fs')).toBe('node:fs')
  })

  test('keeps namespaced ids as is', () => {
    expect(toBuiltin('node:fs')).toBe('node:fs')
    expect(toBuiltin('bun:sqlite')).toBe('bun:sqlite')
  })

  test.runIf(process.versions.bun)('keeps bun ids as is under Bun', () => {
    expect(toBuiltin('bun')).toBe('bun')
    expect(toBuiltin('fs')).toBe('fs')
  })
})
