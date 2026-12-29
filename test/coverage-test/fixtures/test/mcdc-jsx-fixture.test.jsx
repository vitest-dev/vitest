import { expect, test } from 'vitest'
import { Panel } from '../src/mcdc-jsx.jsx'

test('renders the panel', () => {
  expect(Panel({ isOpen: true, isAdmin: true })).toBeTruthy()
  expect(Panel({ isOpen: false, isAdmin: true })).toBeTruthy()
})
