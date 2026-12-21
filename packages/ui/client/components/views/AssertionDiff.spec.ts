import { beforeEach, expect, it } from 'vitest'
import { preferredDiffMode } from '~/composables/error'
import { page, render } from '~/test'
import AssertionDiff from './AssertionDiff.vue'

beforeEach(() => {
  const previous = preferredDiffMode.value
  preferredDiffMode.value = 'unified'
  return () => {
    preferredDiffMode.value = previous
  }
})

it('shares the selected layout across visible diffs', async () => {
  await render(AssertionDiff, { props: { expected: 'a', actual: 'b', diff: 'first diff' } })
  await render(AssertionDiff, { props: { expected: 'c', actual: 'd', diff: 'second diff' } })

  await page.getByRole('button', { name: 'Original diff' }).first().click()
  await expect.element(page.getByText('second diff')).toBeVisible()
})

it('keeps the two sides aligned after an insertion and expands just the requested context', async () => {
  const common = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`)
  const expected = [...common, 'original', ...common].join('\n')
  const actual = [...common, 'replacement', 'added', ...common].join('\n')
  const { container } = await render(AssertionDiff, {
    props: { expected, actual, diff: 'custom matcher output' },
  })

  const gaps = page.getByRole('button', { name: 'Show 7 unchanged lines' })
  expect(gaps.all()).toHaveLength(2)
  await gaps.first().click()
  await page.getByRole('button', { name: 'Side-by-side diff' }).click()
  expect(gaps.all()).toHaveLength(1)
  const commonRow = container.querySelector('[data-line="15"]')?.parentElement?.parentElement
  expect(Array.from(commonRow!.querySelectorAll('code'), (line) => line.textContent)).toEqual([
    'line 1',
    'line 1',
  ])
  await page.getByRole('button', { name: 'Original diff' }).click()
  await expect.element(page.getByText('custom matcher output')).toBeVisible()
})

it('preserves emoji and makes changed whitespace visible', async () => {
  const { container } = await render(AssertionDiff, {
    props: { expected: 'a😀\nvalue', actual: 'a😁\nvalue \t', diff: 'changed' },
  })
  expect(Array.from(container.querySelectorAll('code'), (line) => line.textContent)).toEqual([
    'a😀',
    'value',
    'a😁',
    'value·⇥',
  ])
})

it('preserves ANSI output when the matcher provides only a diff', async () => {
  const { container } = await render(AssertionDiff, {
    props: { diff: '\x1B[32m- <expected>\x1B[39m\n\x1B[31m+ <received>\x1B[39m' },
  })
  expect(container.textContent).toBe('- <expected>\n+ <received>')
  expect(container.querySelector('expected, received')).toBeNull()
})
