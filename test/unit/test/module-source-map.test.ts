import { expect, test } from 'vitest'
import {
  appendCacheMeta,
  appendSourceMap,
  splitCachedModule,
  splitSourceMap,
} from '../../../packages/vitest/src/utils/moduleSourceMap'

test('the code of a cached module has no metadata and no source map', () => {
  const content = appendSourceMap(appendCacheMeta('const a = 1', 'bWV0YQ=='), '{"version":3}')
  expect(splitCachedModule(content)).toEqual({
    code: 'const a = 1',
    sourceMap: '{"version":3}',
    meta: 'bWV0YQ==',
  })
  expect(splitSourceMap(content)).toEqual({ code: 'const a = 1', sourceMap: '{"version":3}' })
})

test('a module that is not from the cache has no metadata', () => {
  expect(splitCachedModule(appendSourceMap('const a = 1', undefined))).toEqual({
    code: 'const a = 1',
    sourceMap: undefined,
    meta: undefined,
  })
})

test('a comment in the code that looks like the metadata stays in the code', () => {
  const code = 'const a = 1\n//# vitestCache=abc\nconst b = 2'
  expect(splitSourceMap(appendSourceMap(code, undefined))).toEqual({ code, sourceMap: undefined })
  expect(splitSourceMap(code)).toEqual({ code, sourceMap: undefined })
})
