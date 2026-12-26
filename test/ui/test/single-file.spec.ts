import type { PreviewServer } from 'vite'
import { expect } from '@playwright/test'
import {
  assertDownloadAttachment,
  assertTestCounts,
  openExplorerItem,
  startHtmlReportPreview,
  test,
} from './helper'

test.describe('html singleFile', () => {
  let previewServer: PreviewServer
  let baseURL: string

  test.beforeAll(async () => {
    const root = './fixtures/single-file'
    const server = await startHtmlReportPreview(
      {
        root,
        run: true,
      },
      {
        root,
        build: { outDir: '.vitest' },
      },
    )
    previewServer = server.previewServer
    baseURL = `${server.url}/`
  })

  test.afterAll(async () => {
    await previewServer.close()
  })

  test('basic', async ({ page }) => {
    const requestUrls: string[] = []
    page.on('request', (request) => {
      requestUrls.push(request.url())
    })

    await page.goto(baseURL)
    await assertTestCounts(page, { pass: 2, fail: 1 })

    // test inlined attachments
    await openExplorerItem(page, 'annotation')
    await assertDownloadAttachment(page, {
      name: 'annotation-body',
      suggestedFilename: 'annotation-body.txt',
      content: 'test-body-content',
    })
    await assertDownloadAttachment(page, {
      name: 'annotation-path',
      suggestedFilename: 'annotation-path.txt',
      content: 'test-path-content\n',
    })

    // validate index.html is the only origin request
    expect(requestUrls).toEqual([baseURL])
  })

  test('coverage', async ({ page }) => {
    const requestUrls: string[] = []
    page.on('request', (request) => {
      requestUrls.push(request.url())
    })

    await page.goto(baseURL)
    await page.getByLabel('Show coverage').click()
    const coverage = page.frameLocator('#vitest-ui-coverage')
    await expect(coverage.getByRole('heading', { name: 'All files' })).toBeVisible()
    await coverage.getByRole('link', { name: 'sum.ts' }).click()
    await expect(coverage.getByText('return a + b')).toBeVisible()

    expect(requestUrls.filter((url) => !url.startsWith('blob:'))).toEqual([baseURL])
  })
})
