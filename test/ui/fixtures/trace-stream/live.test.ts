import { test } from 'vitest'
import { page } from 'vitest/browser'
import { waitForGate } from './helper'

test('previous test', () => {
  document.body.textContent = 'Previous page'
})

test('counter', { repeats: 1 }, async () => {
  const button = document.createElement('button')
  let clicks = 0
  button.textContent = 'Clicks: 0'
  button.onclick = () => {
    button.textContent = `Clicks: ${++clicks}`
  }
  document.body.replaceChildren(button)
  await page.getByRole('button').mark('Render counter')
  await waitForGate('counter')
  await page.getByRole('button').click()
})
