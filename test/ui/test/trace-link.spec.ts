import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { startVitestSimple, startVitestUi, test } from './helper'

const root = './fixtures/trace-failure-only'

function getTraceLinks(stderr: string) {
  return [...stderr.matchAll(/View trace: (\S+)/g)].map((match) => match[1])
}

async function testTraceLink(page: Page, link: string, attempt: string) {
  await page.goto(link)
  const traceView = page.getByTestId('trace-view')
  await expect(traceView.getByTestId('trace-view-title')).toContainText('basic')
  await expect(page.getByAltText('Vitest logo')).toBeHidden()
  await expect(traceView.getByRole('combobox', { name: 'Trace attempt' })).toHaveValue(attempt)
  await expect(traceView.getByTestId('trace-step').last()).toHaveAttribute('aria-selected', 'true')
  await expect(
    traceView.frameLocator('iframe').getByRole('button', { name: 'hello' }),
  ).toBeVisible()
}

test('ui', async ({ browser }) => {
  const { vitest, stderr } = await startVitestUi({
    root,
    watch: true,
    ui: true,
    open: false,
    retry: 1,
  })
  try {
    const links = getTraceLinks(stderr)
    expect(links).toHaveLength(2)
    for (const [index, link] of links.entries()) {
      // a new context has no cookie, so the link has to authenticate it
      const context = await browser.newContext()
      await testTraceLink(await context.newPage(), link, `0:${index}`)
      await context.close()
    }
  } finally {
    await vitest.close()
  }
})

test('html singleFile', async ({ page }, testInfo) => {
  const outputDir = testInfo.outputPath('report with spaces')
  const { stderr } = await startVitestSimple({
    root,
    run: true,
    retry: 1,
    reporters: ['default', ['html', { singleFile: true, outputDir }]],
  })
  const links = getTraceLinks(stderr)
  expect(links).toHaveLength(2)
  expect(links[1]).toMatch(/^file:\/\//)
  await testTraceLink(page, links[1], '0:1')
})

test('no link without a report that can be opened', async ({}, testInfo) => {
  const outputDir = testInfo.outputPath('report')
  const { stderr } = await startVitestSimple({
    root,
    run: true,
    ui: true,
    open: false,
    reporters: ['default', ['html', { outputDir }]],
  })
  expect(stderr).toContain('Trace:')
  expect(getTraceLinks(stderr)).toEqual([])
})
