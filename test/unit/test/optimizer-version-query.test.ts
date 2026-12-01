import { expect, test } from 'vitest'
import { stripViteOptimizerVersionQuery } from '../../../packages/vitest/src/node/environments/normalizeUrl'

test('strips a Vite optimizer version query', () => {
  expect(stripViteOptimizerVersionQuery('/node_modules/dep/index.js?v=hash')).toBe(
    '/node_modules/dep/index.js',
  )
})

test('preserves other query parameters when stripping the optimizer version', () => {
  expect(stripViteOptimizerVersionQuery('/node_modules/dep/index.js?first=1&v=hash&last=2')).toBe(
    '/node_modules/dep/index.js?first=1&last=2',
  )
})

test('returns ids without a query unchanged', () => {
  expect(stripViteOptimizerVersionQuery('/node_modules/dep/index.js')).toBe(
    '/node_modules/dep/index.js',
  )
})

test('preserves queries that do not contain the optimizer version', () => {
  expect(stripViteOptimizerVersionQuery('/node_modules/dep/index.js?first=1&last=2')).toBe(
    '/node_modules/dep/index.js?first=1&last=2',
  )
})
