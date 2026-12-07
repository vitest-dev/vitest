import { test } from 'vitest'
import { page } from 'vitest/browser'
import { setup } from './setup'

const ids = ['s1', 's2', 's3', 's4', 's5']

// Press Play while this runs: playback stops as soon as the next step arrives.
test('live stream', async () => {
  await setup(ids.map((id, i) =>
    `<button style="position: absolute; left: ${20 + i * 70}px; top: ${20 + i * 50}px">${id}</button>`).join(''))
  await page.mark('setup')
  for (const id of ids) {
    await page.getByRole('button', { name: id }).click()
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
})
