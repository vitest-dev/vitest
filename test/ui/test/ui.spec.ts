import type { Page } from '@playwright/test'
import type { PreviewServer } from 'vite'
import type { Vitest } from 'vitest/node'
import { existsSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { expect } from '@playwright/test'
import { join } from 'pathe'
import { resolveApiToken } from '../../../packages/vitest/src/node/config/apiToken'
import {
  assertDownloadAttachment,
  assertImageAttachment,
  assertTestCounts,
  getExplorerItem,
  openExplorerFileItem,
  openExplorerItem,
  startHtmlReportPreview,
  startVitestUi,
  test,
} from './helper'

const TEST_COUNTS = {
  pass: 21,
  fail: 5,
  skip: 2,
  files: {
    pass: 9,
    fail: 3,
    skip: 1,
  },
}

test.describe('ui', () => {
  let vitest: Vitest | undefined
  let pageUrl: string

  test.beforeAll(async () => {
    const server = await startVitestUi({
      root: './fixtures/main',
      watch: true,
      ui: true,
      open: false,
      coverage: { enabled: true },
      experimental: { importDurations: { limit: 10, thresholds: { danger: 0 } } },
      reporters: [],
    })
    vitest = server.vitest
    pageUrl = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
  })

  test('basic', async ({ page }) => {
    await testBasic(page, pageUrl)
  })

  test('cross origin access', async ({ page }) => {
    await testCrossOriginAccess(page, pageUrl)
  })

  test('blocks unauthenticated ui html requests', async ({ request }) => {
    const cleanUrl = new URL(pageUrl)
    cleanUrl.search = ''
    const cleanPageUrl = cleanUrl.toString()

    const tokenless = await request.get(cleanPageUrl)
    expect(tokenless.status()).toBe(403)
    await expect(tokenless.text()).resolves.toContain('Vitest UI requires authentication.')

    const badTokenUrl = new URL(cleanPageUrl)
    badTokenUrl.searchParams.set('token', 'invalid')
    const badToken = await request.get(badTokenUrl.toString())
    expect(badToken.status()).toBe(403)
    await expect(badToken.text()).resolves.toContain('Vitest UI requires authentication.')
  })

  test('does not serve ui html for non-normalized paths that resolve to base', async () => {
    // raw http client to send `..` without normalization
    const url = new URL(pageUrl)
    const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      httpGet(
        { hostname: url.hostname, port: Number(url.port), path: '/x/../__vitest__/' },
        (res) => {
          let text = ''
          res.on('data', (chunk) => {
            text += chunk
          })
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
        },
      ).on('error', reject)
    })
    expect(res).toEqual({ status: 404, text: '' })
  })

  test('blocks unauthenticated coverage requests', async ({ request }) => {
    const base = new URL(pageUrl)
    base.search = ''

    const entry = new URL('coverage/index.html', base).toString()
    const tokenless = await request.get(entry)
    expect(tokenless.status()).toBe(403)
    await expect(tokenless.text()).resolves.toContain('Vitest UI requires authentication.')

    // Connect matches the mount case-insensitively and treats `.` as a
    // boundary, so these must be gated too, not just the `/`-delimited path.
    for (const path of ['Coverage/index.html', 'coverage.', 'coverage./index.html']) {
      const res = await request.get(new URL(path, base).toString())
      expect(res.status(), path).toBe(403)
    }

    const withToken = new URL(entry)
    withToken.searchParams.set('token', vitest!.config.api.token)
    const authed = await request.get(withToken.toString())
    expect(authed.status()).toBe(200)
  })

  test('does not serve the api token file', async ({ request }) => {
    const { tokenPath } = resolveApiToken(vitest!.config.root)
    expect(existsSync(tokenPath)).toBe(true)

    const fsUrl = new URL(join('/@fs/', tokenPath), pageUrl)
    const res = await request.get(fsUrl.toString())
    if (process.platform === 'win32') {
      // On Windows the token may live on a different drive than the project
      // (e.g. LOCALAPPDATA on C: vs repo on D: in CI). Vite strips the drive
      // letter from `/@fs/` paths and re-roots at the cwd drive, so the file is
      // unreachable and Vite responds 404 instead of 403. Both mean it is not
      // served. See https://github.com/vitejs/vite/issues/10802
      expect([403, 404]).toContain(res.status())
    } else {
      expect(res.status()).toBe(403)
    }
  })

  test('allows direct ui access after opening authenticated url', async ({ page }) => {
    const cleanUrl = new URL(pageUrl)
    cleanUrl.search = ''
    const cleanPageUrl = cleanUrl.toString()

    await page.goto(pageUrl)
    await assertTestCounts(page, TEST_COUNTS)
    expect(page.url()).toBe(`${cleanPageUrl}#/`)

    const tokenCookie = (await page.context().cookies(cleanPageUrl)).find(
      (cookie) => cookie.name === 'vitest-ui-token',
    )
    expect(tokenCookie).toMatchObject({
      httpOnly: true,
      sameSite: 'Strict',
    })
    expect(tokenCookie!.expires).toBeGreaterThan(Date.now() / 1000 + 60 * 60 * 24 * 364)

    await page.goto(cleanPageUrl)
    await assertTestCounts(page, TEST_COUNTS)
    expect(page.url()).toBe(`${cleanPageUrl}#/`)
  })

  test('coverage', async ({ page }) => {
    await page.goto(pageUrl)
    await testCoverage(page)
  })

  test('console', async ({ page }) => {
    await page.goto(pageUrl)
    await testConsole(page)
  })

  test('suite report navigation', async ({ page }) => {
    await page.goto(pageUrl)
    await testSuiteReport(page)
  })

  test('error', async ({ page }) => {
    await page.goto(pageUrl)
    await testError(page)
  })

  test('filter', async ({ page }) => {
    await page.goto(pageUrl)
    await testFilter(page, { mode: 'ui' })
  })

  test.describe('virtualization', () => {
    test.use({ virtualization: true })

    test('filter reveals initially invisible explorer item', async ({ page }) => {
      await page.setViewportSize({ width: 1000, height: 500 })
      await page.goto(pageUrl)
      await testFilterInitiallyInvisibleItem(page)
    })

    test('renders explorer items revealed by a viewport resize', async ({ page }) => {
      await page.setViewportSize({ width: 1000, height: 500 })
      await page.goto(pageUrl)

      const rows = page.locator('[data-testid="explorer-item"]:visible')
      await expect(getExplorerItem(page, 'aa-first-file.test.ts')).toBeVisible()
      await expect(getExplorerItem(page, 'zz-last-file.test.ts')).not.toBeVisible()
      const rowCount = await rows.count()

      await page.setViewportSize({ width: 1000, height: 1000 })

      await expect.poll(() => rows.count()).toBeGreaterThan(rowCount)
    })
  })

  test('tags filter', async ({ page }) => {
    await page.goto(pageUrl)
    await testTagsFilter(page, { mode: 'ui' })
  })

  test('dashboard entries filter tests correctly', async ({ page }) => {
    await page.goto(pageUrl)
    await testDashboardFilter(page)
  })

  test('navigate between the dashboard, filtered tests and details in a narrow window', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 760 })
    await page.goto(pageUrl)
    const showTree = page.getByRole('button', { name: 'Show test tree' })
    const hideTree = page.getByRole('button', { name: 'Hide test tree' })
    await expect(showTree).toHaveAttribute('aria-expanded', 'false')
    await page.getByTestId('fail-entry').click()
    await expect(hideTree).toHaveAttribute('aria-expanded', 'true')
    await openExplorerItem(page, 'error.test.ts')
    await expect(page.getByTestId('report')).toBeVisible()
    await expect(showTree).toHaveAttribute('aria-expanded', 'false')

    await showTree.click()
    await expect(page.getByRole('checkbox', { name: 'Fail', exact: true })).toBeChecked()
    await page.getByRole('button', { name: 'Show dashboard' }).click()
    await expect(page.getByTestId('tests-entry')).toBeVisible()
    await page.setViewportSize({ width: 1200, height: 760 })
    await expect(getExplorerItem(page, 'error.test.ts')).toBeVisible()
    await hideTree.click()
    await expect(getExplorerItem(page, 'error.test.ts')).toBeHidden()
    await expect(page.getByTestId('tests-entry')).toBeVisible()
    await showTree.click()
    await expect(getExplorerItem(page, 'error.test.ts')).toBeVisible()
  })

  test('annotations in the report tab', async ({ page }) => {
    await page.goto(pageUrl)
    await testAnnotationsInReport(page)
  })

  test('annotations in the editor tab', async ({ page }) => {
    await page.goto(pageUrl)
    await testAnnotationsInCode(page)
  })

  test('visual regression in the report tab', async ({ page }) => {
    await page.goto(pageUrl)
    await testVisualRegression(page)
  })

  test('can edit file', async ({ page }) => {
    await page.goto(pageUrl)
    await testWriteFile(page, { enabled: true })
  })

  test('can execute', async ({ page }) => {
    await page.goto(pageUrl)
    await testExecute(page, { mode: 'ui' })
  })

  test('module graph', async ({ page }) => {
    await page.goto(pageUrl)
    await testModuleGraph(page, { mode: 'ui' })
  })

  test('follows source mappings in both directions in module info', async ({ page }) => {
    await page.goto(pageUrl)
    await openExplorerFileItem(page, 'sample.test.ts')
    await page.getByTestId('btn-graph').click()
    await page
      .getByRole('region', { name: 'Import Duration Breakdown' })
      .getByRole('button', { name: /sample\.test\.ts$/ })
      .click()

    const dialog = page.getByRole('dialog', { name: 'Module Info' })
    const toggle = dialog.getByRole('button', { name: 'Source map', exact: true })
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await toggle.click()
    const source = dialog.getByRole('region', { name: 'Source' })
    const transformed = dialog.getByRole('region', { name: 'Transformed' })
    const arrow = dialog.locator('path[marker-end]')
    const arrowAlignment = () =>
      arrow.evaluate((path: SVGPathElement) => {
        const matrix = path.getScreenCTM()!
        const start = path.getPointAtLength(0).matrixTransform(matrix)
        const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix)
        const segments = path.closest('[role="dialog"]')!.querySelectorAll('[data-active=true]')
        const [left, right] = Array.from(segments, (el) => el.getBoundingClientRect())
        const [from, to] = start.x < end.x ? [left, right] : [right, left]
        const fromY = from.top + from.height / 2
        const toY = to.top + to.height / 2
        const bounds = path.getBoundingClientRect()
        if (
          Math.abs(start.y - fromY) > 1 ||
          Math.abs(end.y - toY) > 1 ||
          bounds.top < Math.min(fromY, toY) - 1 ||
          bounds.bottom > Math.max(fromY, toY) + 1
        ) {
          return 'misaligned'
        }
        return start.x < end.x ? 'right' : 'left'
      })
    await source.locator('.segment').filter({ hasText: 'expect' }).last().click()
    await expect(transformed.locator('[data-active=true]')).toHaveText(
      /__vite_ssr_import_\d+__\.expect/,
    )
    await expect.poll(arrowAlignment).toBe('right')
    await transformed.locator('.segment').filter({ hasText: 'setTimeout' }).first().hover()
    await expect(source.locator('[data-active=true]')).toHaveText(/setTimeout/)
    await expect.poll(arrowAlignment).toBe('left')
    await toggle.hover()
    await expect(source.locator('[data-active=true]')).toHaveText(/expect/)
    await source.locator('[data-active=true]').click()
    await expect(dialog.locator('[data-active=true]')).toHaveCount(0)
    await expect(arrow).toHaveCount(0)
    await transformed.locator('.segment').filter({ hasText: 'setTimeout' }).first().hover()
    await expect(source.locator('[data-active=true]')).toHaveText(/setTimeout/)
    await toggle.hover()
    await expect(arrow).toHaveCount(0)
    await toggle.click()
    await expect(arrow).toHaveCount(0)
    await expect(dialog.locator('.CodeMirror-code')).toHaveCount(2)
  })
})

test.describe('html report', () => {
  let previewServer: PreviewServer
  let pageUrl: string

  test.beforeAll(async () => {
    const server = await startHtmlReportPreview(
      {
        root: './fixtures/main',
        run: true,
        reporters: 'html',
        experimental: { importDurations: { limit: 10, thresholds: { danger: 0 } } },
        coverage: {
          enabled: true,
        },
      },
      {
        root: './fixtures/main',
        base: '/custom/base/',
        build: { outDir: '.vitest' },
      },
    )
    previewServer = server.previewServer
    pageUrl = `${server.url}/custom/base/`
  })

  test.afterAll(async () => {
    await previewServer?.close()
  })

  test('basic', async ({ page }) => {
    await testBasic(page, pageUrl)
  })

  test('coverage', async ({ page }) => {
    await page.goto(pageUrl)
    await testCoverage(page)
  })

  test('console', async ({ page }) => {
    await page.goto(pageUrl)
    await testConsole(page)
  })

  test('error', async ({ page }) => {
    await page.goto(pageUrl)
    await testError(page)
  })

  test('filter', async ({ page }) => {
    await page.goto(pageUrl)
    await testFilter(page, { mode: 'static' })
  })

  test('tags filter', async ({ page }) => {
    await page.goto(pageUrl)
    await testTagsFilter(page, { mode: 'static' })
  })

  test('dashboard entries filter tests correctly', async ({ page }) => {
    await page.goto(pageUrl)
    await testDashboardFilter(page)
  })

  test('annotations in the report tab', async ({ page }) => {
    await page.goto(pageUrl)
    await testAnnotationsInReport(page)
  })

  test('annotations in the editor tab', async ({ page }) => {
    await page.goto(pageUrl)
    await testAnnotationsInCode(page)
  })

  test('visual regression in the report tab', async ({ page }) => {
    await page.goto(pageUrl)
    await testVisualRegression(page)
  })

  test('suite report navigation', async ({ page }) => {
    await page.goto(pageUrl)
    await testSuiteReport(page)
  })

  test('cannot edit file', async ({ page }) => {
    await page.goto(pageUrl)
    await testWriteFile(page, { enabled: false })
  })

  test('cannot execute', async ({ page }) => {
    await page.goto(pageUrl)
    await testExecute(page, { mode: 'static' })
  })

  test('module graph', async ({ page }) => {
    await page.goto(pageUrl)
    await testModuleGraph(page, { mode: 'static' })
  })
})

async function testBasic(page: Page, pageUrl: string) {
  const pageErrors: unknown[] = []
  page.on('pageerror', (error) => pageErrors.push(error))

  await page.goto(pageUrl)

  // dashboard
  await assertTestCounts(page, TEST_COUNTS)

  // unhandled errors
  await expect(page.getByTestId('unhandled-errors')).toContainText(
    'Vitest caught 2 errors during the test run. This might cause false positive tests. ' +
      'Resolve unhandled errors to make sure your tests are not affected.',
  )

  await expect(page.getByTestId('unhandled-errors-details')).toContainText('Error: error')
  await expect(page.getByTestId('unhandled-errors-details')).toContainText('Unknown Error: 1')

  // report
  await openExplorerFileItem(page, 'sample.test.ts')
  await page.getByText('All tests passed in this file').click()

  // graph tab
  await page.getByTestId('btn-graph').click()
  await expect(page.locator('[data-testid=graph] text')).toContainText('sample.test.ts')

  // console tab
  await page.getByTestId('btn-console').click()
  await expect(page.getByTestId('console')).toContainText('log test')

  expect(pageErrors).toEqual([])
}

async function testModuleGraph(page: Page, options: { mode: 'ui' | 'static' }) {
  await openExplorerFileItem(page, 'sample.test.ts')
  await page.getByTestId('btn-graph').click()
  await expect(page.locator('[data-testid=graph] text')).toBeVisible()
  await expect(page.locator('[data-testid=graph] text')).toHaveText('sample.test.ts')

  const breakdown = page.getByRole('region', { name: 'Import Duration Breakdown' })
  const toggle = page.getByRole('button', { name: /^(Show|Hide) Import Breakdown$/ })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(breakdown.locator('tbody tr').first().getByRole('cell').last()).toHaveText('100%')
  const source = breakdown.getByRole('button', { name: /sample\.test\.ts$/ })
  if (options.mode === 'ui') {
    await source.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Module Info' })
    await expect(dialog.getByText('Transformed', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(breakdown).toBeVisible()
  } else {
    await expect(source).toBeDisabled()
  }
  await page.keyboard.press('Escape')
  await expect(breakdown).toBeHidden()
  await expect(toggle).toBeFocused()

  await openExplorerFileItem(page, 'sample-browser.test.ts')
  await page.getByTestId('btn-graph').click()
  await expect(page.locator('[data-testid=graph] text')).toBeVisible()
  await expect(page.locator('[data-testid=graph] text')).toHaveText('sample-browser.test.ts')
  await toggle.click()
  await expect(breakdown.getByText('No import timings recorded for this file.')).toBeVisible()
  await breakdown.getByRole('button', { name: 'Close import breakdown' }).click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
}

async function testCoverage(page: Page) {
  await page.getByLabel('Show coverage').click()
  await page.frameLocator('#vitest-ui-coverage').getByRole('heading', { name: 'All files' }).click()
}

async function testAnnotationsInReport(page: Page) {
  await test.step('annotated test', async () => {
    await openExplorerItem(page, 'annotated test')

    const annotations = page.getByRole('note')
    await expect(annotations).toHaveCount(2)

    await expect(annotations.first()).toContainText('hello world')
    await expect(annotations.first()).toContainText('notice')
    await expect(annotations.first()).toContainText('annotated.test.ts:4:9')

    await expect(annotations.last()).toContainText('second annotation')
    await expect(annotations.last()).toContainText('notice')
    await expect(annotations.last()).toContainText('annotated.test.ts:5:9')

    const toggle = page.getByRole('button', { name: 'Annotations 2' })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(annotations.first()).toBeHidden()
    await expect(page.getByRole('region', { name: 'Metadata' }).getByText('en-US')).toBeVisible()
  })

  await test.step('annotated typed test', async () => {
    await openExplorerItem(page, 'annotated typed test')

    const annotation = page.getByRole('note')
    await expect(annotation).toHaveCount(1)

    await expect(annotation).toContainText('Missing translation: greeting')
    await expect(annotation).toContainText('warning')
    await expect(annotation).toContainText('annotated.test.ts:9:9')
  })

  await test.step('annotated file test', async () => {
    await openExplorerItem(page, 'annotated file test')

    const annotation = page.getByRole('note')
    await expect(annotation).toHaveCount(1)

    await expect(annotation).toContainText('file annotation')
    await expect(annotation).toContainText('notice')
    await expect(annotation).toContainText('annotated.test.ts:13:9')
    await assertDownloadAttachment(page, {
      name: 'file annotation',
      suggestedFilename: 'file-annotation.txt',
      content: 'hello world\n',
    })
  })

  await test.step('annotated image test', async () => {
    await openExplorerItem(page, 'annotated image test')

    const notes = page.getByRole('note')
    await expect(notes).toHaveCount(3)

    await expect(notes.first()).toContainText('image annotation')
    await expect(notes.first()).toContainText('notice')
    await expect(notes.first()).toContainText('annotated.test.ts:19:9')
    await assertImageAttachment(page, {
      name: 'image annotation',
    })

    const thumbnail = notes.last().getByRole('link')
    await thumbnail.click()
    const viewer = page.getByRole('dialog', { name: 'Image preview' })
    await expect(viewer.getByRole('img', { name: 'icon preview' })).toHaveJSProperty(
      'naturalWidth',
      48,
    )
    await expect(viewer).toContainText('2 / 2')
    await page.keyboard.press('ArrowLeft')
    await expect(viewer.getByRole('img', { name: 'image annotation' })).toBeVisible()
    await viewer.getByRole('button', { name: 'Next image' }).click()
    await expect(viewer.getByRole('img', { name: 'icon preview' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(viewer).toBeHidden()
    await expect(thumbnail).toBeFocused()
  })

  await test.step('annotated with body base64', async () => {
    await openExplorerItem(page, 'annotated with body base64')

    const annotation = page.getByRole('note')
    await expect(annotation).toHaveCount(1)

    await expect(annotation).toContainText('body base64 annotation')
    await expect(annotation).toContainText('notice')
    await expect(annotation).toContainText('annotated.test.ts:31:9')
    await assertDownloadAttachment(page, {
      name: 'body base64 annotation',
      suggestedFilename: 'body-base64-annotation.md',
      content: 'Hello base64 **markdown**',
    })
  })

  await test.step('annotated with body utf-8', async () => {
    await openExplorerItem(page, 'annotated with body utf-8')

    const annotation = page.getByRole('note')
    await expect(annotation).toHaveCount(1)

    await expect(annotation).toContainText('body utf-8 annotation')
    await expect(annotation).toContainText('notice')
    await expect(annotation).toContainText('annotated.test.ts:38:9')
    await assertDownloadAttachment(page, {
      name: 'body utf-8 annotation',
      suggestedFilename: 'body-utf-8-annotation.md',
      content: 'Hello utf-8 **markdown**',
    })
  })
}

async function testAnnotationsInCode(page: Page) {
  await openExplorerFileItem(page, 'annotated.test.ts')
  await page.getByTestId('btn-code').click()

  const annotations = page.getByRole('note')
  await expect(annotations).toHaveCount(9)

  await expect(annotations.first()).toHaveText('notice: hello world')
  await expect(annotations.nth(1)).toHaveText('notice: second annotation')
  await expect(annotations.nth(2)).toHaveText(
    /warning: Missing translation: greeting\nFalling back to English\./,
  )
  await expect(annotations.nth(3)).toHaveText(/notice: file annotation/)
  await expect(annotations.nth(4)).toHaveText('notice: image annotation')
  await expect(annotations.nth(5)).toHaveText('notice: checking the icon')
  await expect(annotations.nth(6)).toHaveText('warning: icon preview')
  await expect(annotations.nth(7)).toHaveText(/notice: body base64 annotation/)
  await expect(annotations.nth(8)).toHaveText(/notice: body utf-8 annotation/)

  await assertDownloadAttachment(page, {
    name: 'file annotation',
    suggestedFilename: 'file-annotation.txt',
    content: 'hello world\n',
  })
  await assertDownloadAttachment(page, {
    name: 'body base64 annotation',
    suggestedFilename: 'body-base64-annotation.md',
    content: 'Hello base64 **markdown**',
  })
  await assertDownloadAttachment(page, {
    name: 'body utf-8 annotation',
    suggestedFilename: 'body-utf-8-annotation.md',
    content: 'Hello utf-8 **markdown**',
  })
  await assertImageAttachment(page, {
    name: 'image annotation',
  })
  await annotations.nth(4).getByRole('link').click()
  const viewer = page.getByRole('dialog', { name: 'Image preview' })
  await expect(viewer.getByRole('img', { name: 'image annotation' })).toBeVisible()
  await expect(viewer.getByRole('button', { name: 'Next image' })).toHaveCount(0)
  await viewer.getByRole('button', { name: 'Close image preview' }).click()
  await expect(viewer).toBeHidden()
}

async function testConsole(page: Page) {
  await openExplorerFileItem(page, 'console.test.ts')
  await page.getByTestId('btn-console').click()
  await page.getByText('/(?<char>\\w)/').click()

  await expect(page.getByText('beforeAll')).toHaveCount(6)
  await expect(page.getByText('afterAll')).toHaveCount(6)
}

async function testError(page: Page) {
  await openExplorerFileItem(page, 'error.test.ts')
  const diff = page.getByTestId('diff')
  await expect(diff.locator('code')).toHaveText('<style>* {border: 2px solid green};</style>')
  await expect(diff.locator('style')).toHaveCount(0)
  await diff.getByRole('button', { name: 'Original diff' }).click()
  await expect(diff).toContainText(
    '- Expected + Received + <style>* {border: 2px solid green};</style>',
  )
  await expect(diff.locator('style')).toHaveCount(0)

  await getExplorerItem(page, 'colored error message').click()
  await expect(page.getByTestId('report')).toHaveText(
    'Failures 1 Error: this-is-blue - /node/error.test.ts:12:17',
    { useInnerText: true },
  )

  // switch to Code tab and verify ANSI is rendered as HTML in the editor line widget
  await page.getByTestId('btn-code').click()
  await expect(page.getByTestId('editor').getByTestId('error-line-gadget')).toHaveText([
    /AssertionError: expected/,
    /Error: this-is-blue/,
  ])
}

async function testSuiteReport(page: Page) {
  const report = page.getByTestId('report')

  async function select(name: string, kind: 'File' | 'Suite' | 'Test') {
    await getExplorerItem(page, name).click()
    await expect(
      page.getByTestId('results-panel').locator('[aria-current="true"]:visible'),
    ).toHaveText(name)
    await expect(page.getByTestId('file-detail').getByText(kind, { exact: true })).toBeVisible()
  }

  await expect(getExplorerItem(page, 'sample.test.ts')).toBeVisible()
  await page.getByPlaceholder('Search...').fill('suite-report')
  await expect(getExplorerItem(page, 'sample.test.ts')).toHaveCount(0)

  await select('suite-report.test.ts', 'File')
  await expect(report.getByRole('heading', { name: 'Failures 3' })).toBeVisible()
  await expect(report).toContainText('before-all-marker')
  await expect(report).toContainText('direct-child-marker')
  await expect(report).toContainText('nested-child-marker')

  await report.getByRole('button', { name: 'failing child', exact: true }).click()
  await expect(report.getByRole('heading', { name: 'Failures 1' })).toBeVisible()
  await expect(report.getByTestId('diff').locator('.changed')).toHaveText(['Express', 'Standard'])

  const successfulSuite = getExplorerItem(page, 'successful suite')
  await select('successful suite', 'Suite')
  await expect(page.getByTestId('report')).toContainText('All tests passed in this suite')

  await select('successful child', 'Test')
  await expect(report).toContainText('The test has passed without any errors')

  await getExplorerItem(page, 'hook failure suite').click()
  await expect(report).toContainText('before-all-marker')
  await expect(report).not.toContainText('direct-child-marker')

  await getExplorerItem(page, 'child failure suite').click()
  await expect(report).toContainText('failing child')
  await expect(report).toContainText('direct-child-marker')
  await expect(report).not.toContainText('before-all-marker')
  const split = report.getByRole('button', { name: 'Side-by-side diff' })
  await split.click()
  await report.getByRole('button', { name: 'failing child', exact: true }).click()
  await expect(page.getByTestId('file-detail').getByText('Test', { exact: true })).toBeVisible()
  await expect(report).toContainText('direct-child-marker')
  await expect(split).toHaveAttribute('aria-pressed', 'true')
  await page.reload()
  await expect(report.getByTestId('diff').locator('code')).toHaveText([
    '{',
    '{',
    '"delivery": "Express shipping",',
    '"delivery": "Standard shipping",',
    '"items": 2,',
    '"items": 2,',
    '}',
    '}',
  ])

  await getExplorerItem(page, 'nested failure suite').click()
  await expect(report).toContainText('failing nested suite')
  await expect(report).toContainText('failing nested child')
  await expect(report).toContainText('nested-child-marker')
  await expect(report).not.toContainText('direct-child-marker')

  // test that the suite can be collapsed and expanded
  await expect(getExplorerItem(page, 'successful child')).toBeVisible()
  await successfulSuite
    .getByRole('button', { name: 'Collapse successful suite', exact: true })
    .click()
  await expect(getExplorerItem(page, 'successful child')).not.toBeVisible()
  await successfulSuite
    .getByRole('button', { name: 'Expand successful suite', exact: true })
    .click()
  await expect(getExplorerItem(page, 'successful child')).toBeVisible()

  // a suite match shows its whole subtree, also after re-expanding a nested suite
  await page.getByPlaceholder('Search...').fill('nested failure')
  await expect(getExplorerItem(page, 'successful suite')).toHaveCount(0)
  await expect(getExplorerItem(page, 'failing nested child')).toBeVisible()

  const nestedSuite = getExplorerItem(page, 'failing nested suite')
  await nestedSuite
    .getByRole('button', { name: 'Collapse failing nested suite', exact: true })
    .dispatchEvent('click')
  await expect(getExplorerItem(page, 'failing nested child')).not.toBeVisible()
  await nestedSuite
    .getByRole('button', { name: 'Expand failing nested suite', exact: true })
    .dispatchEvent('click')
  await expect(getExplorerItem(page, 'failing nested child')).toBeVisible()
}

async function testTagsFilter(page: Page, options: { mode: 'ui' | 'static' }) {
  const running = options.mode === 'static' ? undefined : 0

  await page.getByPlaceholder('Search...').fill('tag:db')

  // only one test with the tag "db"
  await expectExplorerSummary(page, { fail: 0, running, pass: 1, skip: 0 })
  await expect(getExplorerItem(page, 'has tags')).toBeVisible()

  await page.getByPlaceholder('Search...').fill('tag:db && !flaky')
  await expect(page.getByText('No matched test')).toBeVisible()

  await page.getByPlaceholder('Search...').fill('tag:unknown')
  await expect(
    page.getByText('The tag pattern "unknown" is not defined in the configuration'),
  ).toBeVisible()
}

async function testVisualRegression(page: Page) {
  await getExplorerItem(page, 'visual regression test').click()

  const artifact = page.getByRole('note')
  await expect(artifact).toHaveCount(1)

  await expect(artifact.getByRole('heading')).toContainText('Visual Regression')
  await expect(artifact).toContainText('visual-regression.test.ts:7:3')
  await expect(artifact.getByRole('tablist')).toHaveText('Reference')
  await expect(artifact.getByRole('tabpanel').getByRole('img')).not.toHaveJSProperty(
    'naturalWidth',
    0,
  )
}

async function testDashboardFilter(page: Page) {
  const passFilter = page.getByRole('checkbox', { name: 'Pass', exact: true })
  const failFilter = page.getByRole('checkbox', { name: 'Fail', exact: true })
  const skipFilter = page.getByRole('checkbox', { name: 'Skip', exact: true })

  // Initial state should show all tests
  await expect(page.getByTestId('pass-entry')).toBeVisible()
  await expect(page.getByTestId('fail-entry')).toBeVisible()
  await expect(page.getByTestId('total-entry')).toBeVisible()

  // Click "Pass" entry and verify only passing tests are shown
  await page.getByTestId('pass-entry').click()
  await expect(passFilter).toBeChecked()

  // Click "Fail" entry and verify only failing tests are shown
  await page.getByTestId('fail-entry').click()
  await expect(failFilter).toBeChecked()

  // Click "Skip" entry and verify only skipped tests are shown
  await page.getByTestId('skipped-entry').click()
  await expect(skipFilter).toBeChecked()

  // Click "Total" entry to reset filters and show all tests again
  await page.getByTestId('total-entry').click()
  await expect(passFilter).not.toBeChecked()
  await expect(failFilter).not.toBeChecked()
  await expect(skipFilter).not.toBeChecked()
}

async function testFilter(page: Page, options: { mode: 'ui' | 'static' }) {
  const failFilter = page.getByRole('checkbox', { name: 'Fail', exact: true }).locator('..')
  const passFilter = page.getByRole('checkbox', { name: 'Pass', exact: true }).locator('..')
  const onlyTestsFilter = page
    .getByRole('checkbox', { name: 'Only Tests', exact: true })
    .locator('..')
  const summary = page.getByTestId('explorer-summary')
  const runningCount = options.mode === 'static' ? undefined : 0

  // Static reports only contain completed test results.
  const running = summary.getByText(/running/)
  if (options.mode === 'static') {
    await expect(running).toHaveCount(0)
  } else {
    await expect(running).toBeVisible()
  }

  // match all files when no filter
  await page.getByPlaceholder('Search...').fill('')
  await expectExplorerSummary(page, {
    fail: TEST_COUNTS.files.fail,
    running: runningCount,
    pass: TEST_COUNTS.files.pass,
    skip: TEST_COUNTS.files.skip,
  })
  await expect(getExplorerItem(page, 'sample.test.ts')).toBeVisible()

  // count skipped files when filtered
  await page.getByPlaceholder('Search...').fill('skipped.test.ts')
  await expectExplorerSummary(page, {
    fail: 0,
    running: runningCount,
    pass: 0,
    skip: TEST_COUNTS.files.skip,
  })
  await expect(getExplorerItem(page, 'skipped.test.ts')).toBeVisible()
  await openExplorerItem(page, 'skipped test')
  await expect(page.getByTestId('report')).toHaveText('Skipped')

  // "Only Tests" mode text search excludes test file name matches
  await page.getByPlaceholder('Search...').fill('sample.test.ts')
  await expectExplorerSummary(page, { fail: 0, running: runningCount, pass: 1, skip: 0 })
  await expect(getExplorerItem(page, 'sample.test.ts')).toBeVisible()
  await expect(getExplorerItem(page, 'add')).toBeVisible()
  await onlyTestsFilter.click()
  await expectExplorerSummary(page, { fail: 0, running: runningCount, pass: 0, skip: 0 })
  await expect(getExplorerItem(page, 'sample.test.ts')).toHaveCount(0)
  await expect(getExplorerItem(page, 'add')).toHaveCount(0)

  // match all individual tests when no search
  await page.getByPlaceholder('Search...').fill('')
  await expectExplorerSummary(page, {
    fail: TEST_COUNTS.fail,
    running: runningCount,
    pass: TEST_COUNTS.pass,
    skip: TEST_COUNTS.skip,
  })
  await onlyTestsFilter.click()

  // match nothing
  await page.getByPlaceholder('Search...').fill('nothing')
  await expect(page.getByTestId('results-panel').getByText('No matched test')).toBeVisible()
  await expectExplorerSummary(page, { fail: 0, running: runningCount, pass: 0, skip: 0 })

  // searching "add" will match "sample.test.ts" since it includes a test case named "add"
  await page.getByPlaceholder('Search...').fill('add')
  await expectExplorerSummary(page, { fail: 0, running: runningCount, pass: 1, skip: 0 })
  await expect(getExplorerItem(page, 'sample.test.ts')).toBeVisible()

  // match only failing files when fail filter applied
  await page.getByPlaceholder('Search...').fill('')
  await failFilter.click()
  await expectExplorerSummary(page, {
    fail: TEST_COUNTS.files.fail,
    running: runningCount,
    pass: 0,
    skip: 0,
  })
  await expect(getExplorerItem(page, 'error.test.ts')).toBeVisible()
  await expect(getExplorerItem(page, 'sample.test.ts')).toHaveCount(0)

  // match a failed file through its passing child
  await page.getByPlaceholder('Search...').fill('successful child')
  await failFilter.click()
  await passFilter.click()
  await expectExplorerSummary(page, { fail: 1, running: runningCount, pass: 0, skip: 0 })
  await expect(getExplorerItem(page, 'suite-report.test.ts')).toBeVisible()

  // match only pass files when pass filter applied
  await page.getByPlaceholder('Search...').fill('console')
  await expectExplorerSummary(page, { fail: 0, running: runningCount, pass: 1, skip: 0 })
  await expect(getExplorerItem(page, 'console.test.ts')).toBeVisible()
  await expect(getExplorerItem(page, 'sample.test.ts')).toHaveCount(0)

  // html entities in task names are escaped
  await passFilter.click()
  await page.getByPlaceholder('Search...').fill('<MyComponent />')
  // for some reason, the tree is collapsed by default: we need to click on the nav buttons to expand it
  await page.getByTestId('collapse-all').click()
  await page.getByTestId('expand-all').click()
  await expect(getExplorerItem(page, '<MyComponent />')).toBeVisible()
  await expect(getExplorerItem(page, 'task-name.test.ts')).toBeVisible()

  // html entities in task names are escaped
  await page.getByPlaceholder('Search...').fill('<>\'"')
  await expect(getExplorerItem(page, '<>\'"')).toBeVisible()
  await expect(getExplorerItem(page, 'task-name.test.ts')).toBeVisible()

  // pass files with special chars
  await page.getByPlaceholder('Search...').fill('char () - Square root of nine (9)')
  const testItem = getExplorerItem(page, 'char () - Square root of nine (9)')
  await expect(testItem).toBeVisible()
  await expect(testItem.locator('.highlight')).toHaveText('char () - Square root of nine (9)')

  // a partial search with an unclosed parenthesis
  await page.getByPlaceholder('Search...').fill('nine (9')
  await expect(testItem).toBeVisible()
  await expect(testItem.locator('.highlight')).toHaveText('nine (9')
  if (options.mode === 'ui') {
    await testItem.hover()
    await testItem.getByLabel('Run current test').click()
    await expect(page.getByText('The test has passed without any errors')).toBeVisible()
  }
}

async function expectExplorerSummary(
  page: Page,
  expected: { fail: number; running: number | undefined; pass: number; skip: number },
) {
  const running = expected.running == null ? '' : `${expected.running} running `
  await expect(page.getByTestId('explorer-summary')).toHaveText(
    `${expected.fail} failed ${running}${expected.pass} passed ${expected.skip} skipped`,
  )
}

async function testFilterInitiallyInvisibleItem(page: Page) {
  await expect(getExplorerItem(page, 'zz-last-file.test.ts')).not.toBeVisible()
  await page.getByPlaceholder('Search...').fill('zz-last-file.test.ts')
  await expect(getExplorerItem(page, 'zz-last-file.test.ts')).toBeVisible()
}

async function testCrossOriginAccess(page: Page, pageUrl: string) {
  await page.route('https://example.com/**', (route) => {
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<html><body><h1>Faked Cross Origin Site</h1></body></html>',
    })
  })
  await page.goto('https://example.com/', { timeout: 5000 })

  // request html
  const htmlResult = await page.evaluate(async (pageUrl) => {
    try {
      const res = await fetch(pageUrl)
      return res.status
    } catch (e) {
      return e instanceof Error ? e.message : e
    }
  }, pageUrl)
  expect(htmlResult).toBe('Failed to fetch')

  // request websocket
  const wsResult = await page.evaluate(async (pageUrl) => {
    const ws = new WebSocket(new URL('/__vitest_api__', pageUrl))
    return new Promise((resolve) => {
      ws.addEventListener('open', () => {
        resolve('open')
      })
      ws.addEventListener('error', () => {
        resolve('error')
      })
    })
  }, pageUrl)
  expect(wsResult).toBe('error')
}

async function testWriteFile(page: Page, options: { enabled: boolean }) {
  await getExplorerItem(page, 'add').click()
  const codeTabButton = page.getByTestId('btn-code')
  await expect(codeTabButton).toHaveText('Code')
  await codeTabButton.click()
  const editor = page.getByTestId('editor')
  await expect(editor).toContainText('expect(1 + 1).toEqual(2)')
  await editor.click()
  await expect(editor.locator('.CodeMirror-cursors')).toHaveCSS(
    'visibility',
    options.enabled ? 'visible' : 'hidden',
  )
  await page.keyboard.type('\n// edited \n')
  if (options.enabled) {
    await expect(editor).toContainText('// edited')
  } else {
    await expect(editor).not.toContainText('// edited')
  }
}

async function testExecute(page: Page, options: { mode: 'ui' | 'ui-disallow' | 'static' }) {
  if (options.mode === 'ui') {
    await expect(page.getByTestId('btn-run-all')).toBeEnabled()

    const item = getExplorerItem(page, 'add')
    await item.hover()
    await expect(item.getByTestId('btn-run-test')).toBeEnabled()

    const snapshotItem = getExplorerItem(page, 'snapshot.test.ts')
    await snapshotItem.hover()
    await expect(snapshotItem.getByTestId('btn-fix-snapshot')).toBeVisible()
  }
  if (options.mode === 'ui-disallow') {
    await expect(page.getByTestId('btn-run-all')).toBeDisabled()

    const item = getExplorerItem(page, 'add')
    await item.hover()
    await expect(item.getByTestId('btn-run-test')).toBeDisabled()

    const snapshotItem = getExplorerItem(page, 'snapshot.test.ts')
    await snapshotItem.hover()
    await expect(snapshotItem.getByTestId('btn-fix-snapshot')).not.toBeVisible()
  }
  if (options.mode === 'static') {
    await expect(page.getByTestId('btn-run-all')).not.toBeVisible()

    const item = getExplorerItem(page, 'add')
    await item.hover()
    await expect(item.getByTestId('btn-run-test')).not.toBeVisible()

    const snapshotItem = getExplorerItem(page, 'snapshot.test.ts')
    await snapshotItem.hover()
    await expect(snapshotItem.getByTestId('btn-fix-snapshot')).not.toBeVisible()
  }
}

test.describe('standalone', () => {
  let vitest: Vitest | undefined
  let pageUrl: string

  test.beforeAll(async () => {
    const server = await startVitestUi({
      root: './fixtures/main',
      watch: true,
      ui: true,
      standalone: true,
      open: false,
      reporters: [],
    })
    vitest = server.vitest
    pageUrl = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
  })

  test('basic', async ({ page }) => {
    await page.goto(pageUrl)

    // initially no stats
    await assertTestCounts(page, { pass: 0, fail: 0 })

    // run single file
    await getExplorerItem(page, 'sample.test.ts').hover()
    await page.getByRole('button', { name: 'Run current file' }).click()

    // check results
    await page.getByRole('button', { name: 'Show dashboard' }).click()
    await assertTestCounts(page, { pass: 2, fail: 0 })
    expect(vitest?.state.getFiles().map((f) => [f.name, f.result?.state])).toEqual([
      ['sample.test.ts', 'pass'],
    ])
  })
})

test.describe('security', () => {
  let vitest: Vitest | undefined
  let pageUrl: string

  test.beforeAll(async () => {
    const server = await startVitestUi({
      root: './fixtures/main',
      watch: true,
      ui: true,
      open: false,
      api: {
        allowExec: false,
        allowWrite: false,
      },
      reporters: [],
    })
    vitest = server.vitest
    pageUrl = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
  })

  test('cannot write file', async ({ page }) => {
    await page.goto(pageUrl)
    await testWriteFile(page, { enabled: false })
  })

  test('cannot execute', async ({ page }) => {
    await page.goto(pageUrl)
    await testExecute(page, { mode: 'ui-disallow' })
  })
})

test.describe('theme', () => {
  let vitest: Vitest | undefined
  let pageUrl: string

  test.beforeAll(async () => {
    const server = await startVitestUi({
      root: './fixtures/main',
      watch: true,
      ui: { enabled: true, theme: 'dark' },
      standalone: true,
      open: false,
      reporters: [],
    })
    vitest = server.vitest
    pageUrl = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
  })

  test('configured theme overrides stored and system theme', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.addInitScript(() => localStorage.setItem('vueuse-color-scheme', 'light'))
    await page.goto(pageUrl)

    const html = page.locator('html')
    const toggle = page.getByTestId('btn-toggle-dark')
    await expect(toggle).toBeVisible()
    await expect(html).toContainClass('dark')

    await toggle.click()
    await expect(html).not.toContainClass('dark')

    await page.reload()
    await expect(toggle).toBeVisible()
    await expect(html).toContainClass('dark')
  })
})
