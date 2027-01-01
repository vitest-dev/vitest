import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

const failure = (cause: string) => `
import { test } from 'vitest'
import { createError } from './error'
test('fails', () => {
  throw createError(${cause})
})`

// the stack is the same in every test file
const errorFile = `
export function createError(cause) {
  const error = new Error('failed', { cause })
  error.stack = 'Error: failed'
  return error
}`

test('prints every cause of errors with the same message', async () => {
  const { stderr } = await runInlineTests({
    'error.js': errorFile,
    'a.test.js': failure(`new Error('first cause')`),
    'b.test.js': failure(`new Error('second cause')`),
    'c.test.js': failure(`new Error('nested', { cause: 'third cause' })`),
    'd.test.js': failure(`new Error('nested', { cause: 'fourth cause' })`),
  })
  expect(stderr.match(/\w+ cause/g)?.sort()).toEqual([
    'first cause',
    'fourth cause',
    'second cause',
    'third cause',
  ])
})

test('prints every plain object cause with the same message', async () => {
  const { stderr } = await runInlineTests({
    'error.js': errorFile,
    'a.test.js': failure(`{ message: 'request failed', code: 'FIRST_CODE' }`),
    'b.test.js': failure(`{ message: 'request failed', code: 'SECOND_CODE' }`),
  })
  expect(stderr.match(/\w+_CODE/g)?.sort()).toEqual(['FIRST_CODE', 'SECOND_CODE'])
})

test('merges errors with the same cause', async () => {
  const { stderr } = await runInlineTests({
    'error.js': errorFile,
    'a.test.js': failure(`'same cause'`),
    'b.test.js': failure(`'same cause'`),
  })
  expect(stderr.match(/FAIL/g)).toHaveLength(2)
  expect(stderr.match(/same cause/g)).toHaveLength(1)
})
