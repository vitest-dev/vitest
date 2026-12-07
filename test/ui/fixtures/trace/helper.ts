import { page } from 'vitest/browser'

export async function markInHelper(name: string) {
  await page.getByRole('button').mark(name)
}
