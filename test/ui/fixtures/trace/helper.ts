import { page } from 'vitest/browser'

// Real helpers would use `vi.defineHelper` to report the caller's location.
// This one doesn't, so the trace step points at this file.
export async function markInHelper(name: string) {
  await page.getByRole('button').mark(name)
}
