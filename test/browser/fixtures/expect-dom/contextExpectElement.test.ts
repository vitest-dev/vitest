import { expect as globalExpect, test } from 'vitest'
import { page } from 'vitest/browser'
import { render } from './utils'

test('test context expect.element works in browser mode', async ({ expect }) => {
  render(`<p>hello</p>`)

  expect(expect).not.toBe(globalExpect)
  await expect.element(page.getByText('hello')).toBeVisible()
})

test('test context expect.element tracks assertionCalls on context expect', async ({ expect }) => {
  render(`<p>hello</p>`)

  expect.assertions(1)
  await expect.element(page.getByText('hello')).toBeVisible()
})
