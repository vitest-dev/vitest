import type { Page } from '@playwright/test'
import type { PreviewServer } from 'vite'
import type { Vitest } from 'vitest/node'
import { expect } from '@playwright/test'
import {
  assertTestCounts,
  openExplorerItem,
  startHtmlReportPreview,
  startVitestUi,
  test,
} from './helper'

test.describe('ui', () => {
  let vitest: Vitest | undefined
  let baseURL: string

  test.beforeAll(async () => {
    const root = './fixtures/trace'
    const server = await startVitestUi({
      root,
      watch: true,
      ui: true,
      open: false,
    })
    vitest = server.vitest
    baseURL = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
  })

  test.beforeEach(async ({ page }) => {
    await page.goto(baseURL)
    await assertTestCounts(page, { pass: 18, fail: 0 })
  })

  test('basic', async ({ page }) => {
    await testBasic(page)
  })

  test('viewport', async ({ page }) => {
    await testViewport(page)
  })

  test('step in helper does not open editor', async ({ page }) => {
    await testHelperStep(page)
  })

  test('popover', async ({ page }) => {
    await testPopover(page)
  })

  test('multiple match highlight', async ({ page }) => {
    await testMultipleMatchHighlight(page)
  })

  test('pseudo-state', async ({ page }) => {
    await testPseudoState(page)
  })

  test('css-link', async ({ page }) => {
    await testCssLink(page)
  })

  test('image', async ({ page }) => {
    await testImage(page)
  })

  test('scroll', async ({ page }) => {
    await testScroll(page)
  })

  test('nested', async ({ page }) => {
    await testNested(page)
  })

  test('attempts', async ({ page }) => {
    await testAttempts(page)
    await testAttemptSeeds(page)
    await testAttemptExample(page)
  })

  test('persists selection in URL', async ({ page }) => {
    await testPersistsSelectionInURL(page)
  })

  test('persists attempt in URL', async ({ page }) => {
    await testPersistsAttemptInURL(page)
  })

  test('focused trace mode', async ({ page }) => {
    await testFocusedTraceMode(page)
  })

  test('persists resized trace panes across reloads', async ({ page }) => {
    await testPersistsResizedTracePanes(page)
  })

  test('zoom', async ({ page }) => {
    await testZoom(page)
  })

  test('aria snapshot', async ({ page }) => {
    await testAriaSnapshot(page)
  })

  test('playback', async ({ page }) => {
    await testPlayback(page)
  })
})

test.describe('html reporter', () => {
  let previewServer: PreviewServer
  let baseURL: string

  test.beforeAll(async () => {
    const root = './fixtures/trace'
    const server = await startHtmlReportPreview(
      {
        root,
        run: true,
        ui: false,
        reporters: 'html',
        browser: {
          traceView: {
            mode: 'on',
            inlineImages: true,
          },
        },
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

  test.beforeEach(async ({ page }) => {
    await page.goto(baseURL)
    await assertTestCounts(page, { pass: 18, fail: 0 })
  })

  test('basic', async ({ page }) => {
    await testBasic(page)
  })

  test('viewport', async ({ page }) => {
    await testViewport(page)
  })

  test('popover', async ({ page }) => {
    await testPopover(page)
  })

  test('multiple match highlight', async ({ page }) => {
    await testMultipleMatchHighlight(page)
  })

  test('pseudo-state', async ({ page }) => {
    await testPseudoState(page)
  })

  test('css-link', async ({ page }) => {
    await testCssLink(page)
  })

  test('image', async ({ page }) => {
    await testImage(page)
  })

  test('scroll', async ({ page }) => {
    await testScroll(page)
  })

  test('nested', async ({ page }) => {
    await testNested(page)
  })

  test('attempts', async ({ page }) => {
    await testAttempts(page)
    await testAttemptSeeds(page)
    await testAttemptExample(page)
  })

  test('persists selection in URL', async ({ page }) => {
    await testPersistsSelectionInURL(page)
  })

  test('persists attempt in URL', async ({ page }) => {
    await testPersistsAttemptInURL(page)
  })

  test('focused trace mode', async ({ page }) => {
    await testFocusedTraceMode(page)
  })

  test('persists resized trace panes across reloads', async ({ page }) => {
    await testPersistsResizedTracePanes(page)
  })

  test('zoom', async ({ page }) => {
    await testZoom(page)
  })

  test('aria snapshot', async ({ page }) => {
    await testAriaSnapshot(page)
  })
})

async function testAriaSnapshot(page: Page) {
  const traceView = page.getByTestId('trace-view')
  await openExplorerItem(page, 'simple')
  const traceSteps = traceView.getByTestId('trace-step')
  await traceSteps.nth(0).click()

  // DOM snapshot is shown by default
  const viewSelect = traceView.getByRole('combobox', { name: 'Trace snapshot view' })
  const showHighlightCheckbox = traceView.getByRole('checkbox', { name: 'Show highlight' })
  const zoomTrigger = traceView.getByTestId('trace-zoom-trigger')
  await expect(viewSelect).toHaveValue('dom')
  await expect(showHighlightCheckbox).toBeEnabled()
  await expect(zoomTrigger).toBeEnabled()
  await expect(
    traceView.frameLocator('iframe').getByRole('button', { name: 'Simple' }),
  ).toBeVisible()

  // aria view shows the captured accessibility tree and disables DOM-only controls
  const ariaSnapshot = traceView.getByTestId('trace-aria-snapshot')
  await viewSelect.selectOption('aria')
  await expect(ariaSnapshot).toHaveText('- button "Simple"')
  await expect(traceView.locator('iframe')).toHaveCount(0)
  await expect(showHighlightCheckbox).toBeDisabled()
  await expect(zoomTrigger).toBeDisabled()

  // selected view is kept across steps and reloads
  await traceSteps.nth(1).click()
  await expect(ariaSnapshot).toHaveText('- button "Another"')
  await page.reload()
  await expect(viewSelect).toHaveValue('aria')
  await expect(ariaSnapshot).toHaveText('- button "Another"')

  // switching back rebuilds the DOM snapshot with highlight
  await viewSelect.selectOption('dom')
  const traceFrame = traceView.frameLocator('iframe')
  await expect(traceFrame.getByRole('button', { name: 'Another' })).toBeVisible()
  await expect(traceFrame.getByTestId('trace-view-highlight')).toBeVisible()
}

async function testHelperStep(page: Page) {
  const openInEditorRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/__open-in-editor')) {
      openInEditorRequests.push(request.url())
    }
  })

  const traceView = page.getByTestId('trace-view')
  await openExplorerItem(page, 'helper-mark')
  const traceSteps = traceView.getByTestId('trace-step')
  const traceStepNames = traceView.getByTestId('trace-step-name')
  await expect
    .poll(() => traceStepNames.allInnerTexts())
    .toEqual(['Render in test', 'Render in helper', 'test finished'])

  // step located in the test file switches to the editor view
  await traceSteps.nth(0).click()
  await expect(page.getByTestId('btn-code')).toHaveAttribute('aria-pressed', 'true')
  const activeLine = page.getByTestId('editor').locator('.CodeMirror-activeline')
  await expect(activeLine).toContainText('Render in test')

  // step located in another file only updates the trace view
  await traceSteps.nth(1).click()
  await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(activeLine).toContainText('Render in test')
  expect(openInEditorRequests).toEqual([])
}

async function testBasic(page: Page) {
  // selecting test case opens trace viewer
  const traceView = page.getByTestId('trace-view')
  await expect(traceView).toBeHidden()
  await openExplorerItem(page, 'simple')
  await expect(traceView).toBeVisible()

  const traceSteps = traceView.getByTestId('trace-step')
  const traceStepNames = traceView.getByTestId('trace-step-name')
  await expect
    .poll(() => traceStepNames.allInnerTexts())
    .toEqual(['Render simple', 'Render another', 'test finished'])

  // selecting steps should open source code view
  await expect(page.getByTestId('btn-report')).toHaveAttribute('aria-pressed', 'true')
  await traceSteps.nth(0).click()
  await expect(page.getByTestId('btn-code')).toHaveAttribute('aria-pressed', 'true')
  await expect(traceSteps.nth(0)).toBeFocused()

  // verify source location highlight
  const activeLine = page.getByTestId('editor').locator('.CodeMirror-activeline')
  await expect(activeLine).toContainText('Render simple')

  // markers ordered by 'test finished' > 'Render simple' > 'Render another'
  const editor = page.getByTestId('editor')
  const traceEditorMarkers = editor.getByTestId('trace-editor-marker')
  const traceGutter = editor.locator('.CodeMirror-gutter.trace-step-gutter')
  await expect(traceGutter).toBeVisible()
  await expect(traceEditorMarkers).toHaveCount(3)
  await expect(traceEditorMarkers.nth(1)).toHaveAttribute('aria-current', 'step')
  await expect(traceEditorMarkers.nth(2)).not.toHaveAttribute('aria-current', 'step')

  // verify snapshot replay in iframe
  const traceFrame = traceView.frameLocator('iframe')
  await expect(traceFrame.getByRole('button', { name: 'Simple' })).toBeVisible()

  // verify selector highlight
  const traceHighlight = traceFrame.getByTestId('trace-view-highlight')
  const showHighlightCheckbox = traceView.getByRole('checkbox', { name: 'Show highlight' })
  await expect(traceHighlight).toBeVisible()
  await expect(showHighlightCheckbox).toBeChecked()

  // hide selector highlight and persist preference across reloads
  await showHighlightCheckbox.uncheck()
  await expect(traceHighlight).toBeHidden()
  await page.reload()
  await expect(traceView).toBeVisible()
  await expect(traceHighlight).toBeHidden()
  await expect(showHighlightCheckbox).not.toBeChecked()
  await showHighlightCheckbox.check()
  await expect(traceHighlight).toBeVisible()

  // selecting 2nd trace step with keyboard and verify again
  await traceSteps.nth(0).press('ArrowDown')
  await expect(traceFrame.getByRole('button', { name: 'Another' })).toBeVisible()
  await expect(activeLine).toContainText('Render another')
  await expect(traceSteps.nth(1)).toBeFocused()
  await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(traceEditorMarkers.nth(1)).not.toHaveAttribute('aria-current', 'step')
  await expect(traceEditorMarkers.nth(2)).toHaveAttribute('aria-current', 'step')

  await traceSteps.nth(1).press('End')
  await expect(traceSteps.nth(2)).toBeFocused()
  await expect(traceSteps.nth(2)).toHaveAttribute('aria-selected', 'true')
  await traceSteps.nth(2).press('ArrowDown')
  await expect(traceSteps.nth(2)).toBeFocused()
  await traceSteps.nth(2).press('Home')
  await expect(traceSteps.nth(0)).toBeFocused()
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
  await traceSteps.nth(0).press('ArrowUp')
  await expect(traceSteps.nth(0)).toBeFocused()

  // selecting 1st trace step from editor and verify again
  await traceEditorMarkers.nth(1).click()
  await expect(traceFrame.getByRole('button', { name: 'Simple' })).toBeVisible()
  await expect(traceEditorMarkers.nth(1)).toHaveAttribute('aria-current', 'step')
  await expect(traceEditorMarkers.nth(2)).not.toHaveAttribute('aria-current', 'step')
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')

  // verify selecting another test switches trace viewer
  await openExplorerItem(page, 'switch-target')
  await expect(traceView).toBeVisible()
  await expect(traceFrame.getByRole('button', { name: 'Switch Target' })).toBeVisible()

  // verify closing trace viewer doesn't immediately auto-open it again
  await traceView.getByRole('button', { name: 'Close Trace Viewer' }).click()
  await expect(traceView).toBeHidden()
  await expect(traceGutter).toHaveCount(0)

  // reopen the trace viewer from the report
  await page.getByTestId('btn-report').click()
  await page.getByTestId('trace-open-button').click()
  await expect(traceView).toBeVisible()
  await expect(traceFrame.getByRole('button', { name: 'Switch Target' })).toBeVisible()
}

async function testZoom(page: Page) {
  await openExplorerItem(page, 'zoom')

  const traceView = page.getByTestId('trace-view')
  const traceFrame = traceView.frameLocator('iframe')
  const iframe = traceView.locator('iframe')
  const zoomTrigger = traceView.getByTestId('trace-zoom-trigger')
  const zoomPopover = page.getByTestId('trace-zoom-popover')
  const zoomPercent = zoomPopover.getByTestId('trace-zoom-percent')
  const zoomIn = zoomPopover.getByRole('button', { name: 'Zoom In' })
  const zoomOut = zoomPopover.getByRole('button', { name: 'Zoom Out' })
  const fitToPane = zoomPopover.getByRole('button', { name: 'Fit' })
  const resetZoom = zoomPopover.getByRole('button', { name: 'Reset' })

  // wait for the snapshot replay
  await expect(traceFrame.getByRole('button', { name: 'Two' })).toBeVisible()

  // verify zoom label and scaled iframe width of the 400px wide fixture viewport
  async function expectZoom(scale: number) {
    await expect(zoomTrigger).toHaveText(`${Math.round(scale * 100)}%`)
    await expect.poll(async () => (await iframe.boundingBox())!.width).toBeCloseTo(400 * scale, 0)
  }

  // actual size by default
  await expectZoom(1)
  await zoomTrigger.click()
  await expect(zoomPercent).toHaveText('100%')
  await expect(resetZoom).toBeDisabled()

  // step through levels and persist across reloads
  await zoomOut.click()
  await expectZoom(0.75)
  await zoomOut.click()
  await expectZoom(0.5)
  await page.reload()
  await expectZoom(0.5)

  // The 400x600 fixture is constrained by the replay pane's height.
  const preview = traceView.getByRole('region', { name: 'Trace preview' })
  const fitScale = (await preview.evaluate((el) => el.clientHeight)) / 600
  await zoomTrigger.click()
  await fitToPane.click()
  await expectZoom(fitScale)
  await page.reload()
  await expectZoom(fitScale)

  // zoom in from fit goes to the next level
  await zoomTrigger.click()
  await zoomIn.click()
  await expectZoom(0.5)

  // back to actual size
  await resetZoom.click()
  await expectZoom(1)
  await expect(resetZoom).toBeDisabled()
}

async function testViewport(page: Page) {
  await openExplorerItem(page, 'viewport')

  const traceView = page.getByTestId('trace-view')
  const traceSteps = traceView.getByTestId('trace-step-name')
  const traceFrame = traceView.frameLocator('iframe')
  await expect(traceView).toBeVisible()
  await traceSteps.getByText('Render viewport').click()
  await expect(traceFrame.locator('.viewport-pass')).toBeVisible()
}

async function testPopover(page: Page) {
  await openExplorerItem(page, 'popover')

  const traceView = page.getByTestId('trace-view')
  const traceSteps = traceView.getByTestId('trace-step-name')
  const traceFrame = traceView.frameLocator('iframe')
  const popoverContent = traceFrame.getByText('Popover content')
  await expect(traceView).toBeVisible()
  await traceSteps.getByText('Render closed popover').click()
  await expect(popoverContent).toBeHidden()
  await traceSteps.getByText('Render open popover').click()
  await expect(popoverContent).toBeVisible()
  await traceSteps.getByText('Render closed popover').click()
  await expect(popoverContent).toBeHidden()
}

async function testMultipleMatchHighlight(page: Page) {
  await openExplorerItem(page, 'multiple-match')

  const traceView = page.getByTestId('trace-view')
  const traceFrame = traceView.frameLocator('iframe')
  const traceHighlight = traceFrame.getByTestId('trace-view-highlight')
  const showHighlightCheckbox = traceView.getByRole('checkbox', { name: 'Show highlight' })
  await expect(traceView).toBeVisible()
  await traceView.getByTestId('trace-step-name').getByText('Render multiple').click()
  await expect(traceFrame.getByRole('button', { name: 'Three' })).toBeVisible()
  await expect(traceHighlight).toHaveCount(3)
  const buttons = traceFrame.getByRole('button')
  for (let i = 0; i < 3; i++) {
    expect(await traceHighlight.nth(i).boundingBox()).toEqual(await buttons.nth(i).boundingBox())
  }

  // toggle hides and shows all highlights
  await showHighlightCheckbox.uncheck()
  for (let i = 0; i < 3; i++) {
    await expect(traceHighlight.nth(i)).toBeHidden()
  }
  await showHighlightCheckbox.check()
  for (let i = 0; i < 3; i++) {
    await expect(traceHighlight.nth(i)).toBeVisible()
  }
}

async function testPseudoState(page: Page) {
  await openExplorerItem(page, 'pseudo-state')

  const traceView = page.getByTestId('trace-view')
  const traceSteps = traceView.getByTestId('trace-step-name')
  const traceFrame = traceView.frameLocator('iframe')

  await expect(traceView).toBeVisible()

  const pseudoOff = ['background-color', 'rgb(255, 200, 200)'] as const
  const pseudoOn = ['background-color', 'rgb(253, 224, 71)'] as const

  // trace view replays hover state at the time of snapshot
  await traceSteps.nth(0).click()
  await expect(traceFrame.getByText('Test hover 1')).toHaveCSS(...pseudoOn)
  await expect(traceFrame.getByText('Test hover 2')).toHaveCSS(...pseudoOff)
  await traceSteps.nth(1).click()
  await expect(traceFrame.getByText('Test hover 1')).toHaveCSS(...pseudoOff)
  await expect(traceFrame.getByText('Test hover 2')).toHaveCSS(...pseudoOn)

  // trace view reacts to interaction during the replay
  // this is verified manually but seems flaky on playwright
  // maybe because it clicks inside shadow-dom inside iframe
  await expect(async () => {
    await traceFrame.getByText('Test hover 1').click()
    await expect(traceFrame.getByText('Test hover 1')).toHaveCSS(...pseudoOn)
  }).toPass()

  // focus
  await expect(traceFrame.locator('.test-focus')).toHaveCSS(...pseudoOff)
  await traceSteps.nth(3).click()
  await expect(traceFrame.locator('.test-focus')).toHaveCSS(...pseudoOn)
  // restoring pseudo-state keeps case-sensitive class matching
  await expect(traceFrame.locator('.test-focus')).toHaveCSS('color', 'rgb(0, 128, 0)')

  // focus-within
  await expect(traceFrame.locator('.test-focus-within')).toHaveCSS(...pseudoOff)
  await traceSteps.nth(4).click()
  await expect(traceFrame.locator('.test-focus-within')).toHaveCSS(...pseudoOn)

  // active
  await expect(traceFrame.locator('.test-active')).toHaveCSS(...pseudoOff)
  await traceSteps.nth(5).click()
  await expect(traceFrame.locator('.test-active')).toHaveCSS(...pseudoOn)

  // focus-visible
  await expect(traceFrame.locator('.test-focus-visible')).toHaveCSS(...pseudoOff)
  await traceSteps.nth(7).click()
  await expect(traceFrame.locator('.test-focus-visible')).toHaveCSS(...pseudoOn)
}

async function testCssLink(page: Page) {
  await openExplorerItem(page, 'css-link')

  const traceView = page.getByTestId('trace-view')
  const traceFrame = traceView.frameLocator('iframe')
  await expect(traceView).toBeVisible()
  await expect(traceFrame.getByRole('button', { name: 'Linked CSS' })).toHaveCSS(
    'color',
    'rgb(50, 100, 255)',
  )
}

async function testImage(page: Page) {
  await openExplorerItem(page, 'image')

  const traceView = page.getByTestId('trace-view')
  const traceFrame = traceView.frameLocator('iframe')
  await expect(traceView).toBeVisible()
  await expect(traceFrame.getByAltText('local trace asset')).not.toHaveJSProperty('naturalWidth', 0)
}

async function testScroll(page: Page) {
  await openExplorerItem(page, 'scroll')

  const traceView = page.getByTestId('trace-view')
  const traceFrame = traceView.frameLocator('iframe')
  await expect(traceView).toBeVisible()
  await expect(traceFrame.getByText('(0, 0)')).not.toBeInViewport()
  await expect(traceFrame.getByText('(300, 300)')).toBeInViewport()
}

async function testAttempts(page: Page) {
  await openExplorerItem(page, 'retried test')

  const traceView = page.getByTestId('trace-view')
  const traceFrame = traceView.frameLocator('iframe')
  const traceSteps = traceView.getByTestId('trace-step')

  await expect(traceView).toBeVisible()
  const attemptSelect = traceView.getByRole('combobox', { name: 'Trace attempt' })
  await expect(attemptSelect.locator('option')).toHaveText([
    'Initial run',
    '1st retry',
    '2nd retry',
  ])

  await expect(attemptSelect).toHaveValue('0:0')
  await expect(traceFrame.getByText('retryCount: 0')).toBeVisible()
  await expect(traceFrame.getByText('repeatCount: 0')).toBeVisible()

  // trace step is reset to first step when switching attempts
  await traceSteps.nth(1).click()
  await attemptSelect.selectOption('0:1')
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByText('retryCount: 1')).toBeVisible()
  await expect(traceFrame.getByText('repeatCount: 0')).toBeVisible()

  await attemptSelect.selectOption('0:2')
  await expect(traceFrame.getByText('retryCount: 2')).toBeVisible()
  await expect(traceFrame.getByText('repeatCount: 0')).toBeVisible()
}

// each attempt shows its seed, also a repeat that passed on its first run
async function testAttemptSeeds(page: Page) {
  await openExplorerItem(page, 'seeded repeated test')

  const traceView = page.getByTestId('trace-view')
  const attemptSelect = traceView.getByRole('combobox', { name: 'Trace attempt' })
  const seed = traceView.getByTestId('trace-attempt-seed')
  await expect(attemptSelect.locator('option')).toHaveText(['Initial run', '1st repeat'])

  await expect(seed).toHaveText(/^\s*Seed [0-9a-f]{16}\s*$/)
  const initialSeed = await seed.textContent()
  await attemptSelect.selectOption('1:0')
  await expect(seed).toHaveText(/^\s*Seed [0-9a-f]{16}\s*$/)
  await expect(seed).not.toHaveText(initialSeed!)
  // a passed attempt has no replay command to copy
  await expect(traceView.getByRole('button', { name: 'Copy the replay command' })).toHaveCount(0)
}

// the example runs before the initial run, and it has no seed
async function testAttemptExample(page: Page) {
  await openExplorerItem(page, 'test with an example')

  const traceView = page.getByTestId('trace-view')
  const attemptSelect = traceView.getByRole('combobox', { name: 'Trace attempt' })
  const seed = traceView.getByTestId('trace-attempt-seed')
  await expect(attemptSelect.locator('option')).toHaveText(['1st example', 'Initial run'])

  await expect(attemptSelect).toHaveValue('0:0')
  await expect(seed).toHaveCount(0)
  await attemptSelect.selectOption('1:0')
  await expect(seed).toHaveText(/^\s*Seed [0-9a-f]{16}\s*$/)
}

async function testNested(page: Page) {
  await openExplorerItem(page, 'nested')

  const traceView = page.getByTestId('trace-view')
  const traceStepNames = traceView.getByTestId('trace-step-name')
  await expect(traceView).toBeVisible()
  await expect
    .poll(() => traceStepNames.allInnerTexts())
    .toEqual([
      'Outer group',
      'Outer mark',
      'Inner group',
      'Inner mark',
      'click',
      'Sibling mark',
      'test finished',
    ])
}

async function testPlayback(page: Page) {
  await openExplorerItem(page, 'nested')

  const traceView = page.getByTestId('trace-view')
  const traceSteps = traceView.getByTestId('trace-step')
  const toggle = traceView.getByTestId('trace-playback-toggle')
  const cursor = traceView.getByTestId('trace-playback-cursor')
  const speed = traceView.getByRole('slider', { name: 'Playback speed' })
  await expect(traceSteps).toHaveCount(7)
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
  await expect(traceView.getByTestId('trace-playback-speed')).toHaveText('1x')
  await expect(cursor).toBeHidden()

  // the click step first shows the page before the click, while the cursor
  // moves onto the button and clicks it
  const traceFrame = traceView.frameLocator('iframe')
  const leaf = traceFrame.getByRole('button', { name: 'Leaf' })
  await toggle.click()
  await expect(toggle).toHaveText('Pause')
  await expect(traceSteps.nth(4)).toHaveAttribute('aria-selected', 'true')
  await expect(leaf).toBeVisible()
  await expect(cursor).toBeVisible()
  const leafBox = (await leaf.boundingBox())!
  await expect
    .poll(async () => {
      const box = (await cursor.boundingBox())!
      return [Math.round(box.x), Math.round(box.y)]
    })
    .toEqual([
      Math.round(leafBox.x + leafBox.width / 2),
      Math.round(leafBox.y + leafBox.height / 2),
    ])
  await expect(traceView.getByTestId('trace-playback-click')).toHaveCount(1)

  // then the page after the click, which removed the button
  await expect(leaf).toBeHidden()
  await expect(traceFrame.getByRole('button', { name: 'Sibling' })).toBeVisible()
  await expect(traceSteps.nth(4)).toHaveAttribute('aria-selected', 'true')

  // pause keeps the current step
  await toggle.click()
  await expect(toggle).toHaveText('Play')
  await expect(cursor).toBeHidden()
  await expect(traceView.getByTestId('trace-playback-click')).toHaveCount(0)
  await expect(traceSteps.nth(4)).toHaveAttribute('aria-selected', 'true')
  await expect(leaf).toBeHidden()

  // resume faster and play until the last step
  await speed.fill('4')
  await expect(traceView.getByTestId('trace-playback-speed')).toHaveText('4x')
  await toggle.click()
  await expect(traceSteps.nth(6)).toHaveAttribute('aria-selected', 'true')
  await expect(toggle).toHaveText('Play')
  await expect(cursor).toBeHidden()

  // playing from the last step restarts, and selecting a step stops it
  await toggle.click()
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
  await expect(toggle).toHaveText('Pause')
  await traceSteps.nth(2).click()
  await expect(toggle).toHaveText('Play')
  await expect(traceSteps.nth(2)).toHaveAttribute('aria-selected', 'true')
}

async function testPersistsSelectionInURL(page: Page) {
  await openExplorerItem(page, 'simple')
  const testId = getHashParams(page).test
  expect(testId).toBeDefined()

  const traceView = page.getByTestId('trace-view')
  const traceSteps = traceView.getByTestId('trace-step')
  const traceFrame = traceView.frameLocator('iframe')

  // Opening a test selects its first trace step and persists it in the URL.
  await expect(traceView).toBeVisible()
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByRole('button', { name: 'Simple' })).toBeVisible()
  await expect
    .poll(() => getHashParams(page))
    .toMatchObject({
      traceStep: '0',
      test: testId,
    })
  expect(getHashParams(page)).not.toHaveProperty('traceAttempt')

  // Reloading restores the auto-opened default step.
  await page.reload()
  await expect
    .poll(() => getHashParams(page))
    .toMatchObject({
      traceStep: '0',
      test: testId,
    })
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByRole('button', { name: 'Simple' })).toBeVisible()

  // Selecting another trace step updates the URL and rendered snapshot.
  await traceSteps.nth(1).click()
  await expect
    .poll(() => getHashParams(page))
    .toMatchObject({
      traceStep: '1',
      test: testId,
    })
  expect(getHashParams(page)).not.toHaveProperty('traceAttempt')
  await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByRole('button', { name: 'Another' })).toBeVisible()

  // Reloading preserves the same URL, selected step, and rendered snapshot.
  await page.reload()
  await expect
    .poll(() => getHashParams(page))
    .toMatchObject({
      traceStep: '1',
      test: testId,
    })
  expect(getHashParams(page)).not.toHaveProperty('traceAttempt')
  await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByRole('button', { name: 'Another' })).toBeVisible()

  // Invalid attempt and step values fall back to the first available entry.
  const invalidSelectionUrl = new URL(page.url())
  const invalidParams = new URLSearchParams(invalidSelectionUrl.hash.split('?')[1])
  invalidParams.set('traceAttempt', 'constructor')
  invalidParams.set('traceStep', '999')
  invalidSelectionUrl.hash = `/?${invalidParams}`
  // Leave the app so the invalid URL exercises initialization, not hash navigation.
  await page.goto('about:blank')
  await page.goto(invalidSelectionUrl.href)
  await expect
    .poll(() => getHashParams(page))
    .toMatchObject({
      traceStep: '0',
      test: testId,
    })
  expect(getHashParams(page)).not.toHaveProperty('traceAttempt')
  await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByRole('button', { name: 'Simple' })).toBeVisible()

  // Closing removes only trace state and preserves the selected test.
  await traceView.getByRole('button', { name: 'Close Trace Viewer' }).click()
  await expect(traceView).not.toBeVisible()
  const params = getHashParams(page)
  expect(params).toMatchObject({ test: testId })
  expect(params).not.toHaveProperty('traceAttempt')
  expect(params).not.toHaveProperty('traceStep')
}

async function testPersistsAttemptInURL(page: Page) {
  await openExplorerItem(page, 'retried test')
  const testId = getHashParams(page).test
  expect(testId).toBeDefined()

  const traceView = page.getByTestId('trace-view')
  const traceFrame = traceView.frameLocator('iframe')

  // Selecting a retry writes its attempt key to the URL.
  await traceView.getByRole('combobox', { name: 'Trace attempt' }).selectOption('0:1')
  await expect
    .poll(() => getHashParams(page))
    .toMatchObject({
      traceAttempt: '0:1',
      traceStep: '0',
      test: testId,
    })
  await expect(traceFrame.getByText('retryCount: 1')).toBeVisible()

  // Reloading preserves the same URL and selected retry snapshot.
  await page.reload()
  await expect
    .poll(() => getHashParams(page))
    .toMatchObject({
      traceAttempt: '0:1',
      traceStep: '0',
      test: testId,
    })
  await expect(traceView.getByRole('combobox', { name: 'Trace attempt' })).toHaveValue('0:1')
  await expect(traceFrame.getByText('retryCount: 1')).toBeVisible()
}

async function testFocusedTraceMode(page: Page) {
  // Opening the trace layout without a selection shows its empty state.
  const standardUrl = page.url()
  const emptyTraceUrl = new URL(standardUrl)
  emptyTraceUrl.hash = '/?layout=trace'
  await page.goto(emptyTraceUrl.href)
  await expect(page.getByText('No trace found')).toBeVisible()

  // Select a trace step in the standard layout.
  await page.goto(standardUrl)
  await openExplorerItem(page, 'simple')
  const traceView = page.getByTestId('trace-view')
  const traceSteps = traceView.getByTestId('trace-step')
  const traceFrame = traceView.frameLocator('iframe')
  await expect(traceView.getByTestId('trace-view-title')).toHaveText('Trace Viewer')
  await traceSteps.nth(1).click()
  await expect(traceFrame.getByRole('button', { name: 'Another' })).toBeVisible()

  // Follow its new-tab URL in the current page to inspect the focused layout.
  const openFocusedTrace = traceView.getByRole('link', { name: 'Open Trace Viewer in New Tab' })
  await expect(openFocusedTrace).toHaveAttribute('target', '_blank')
  const focusedUrl = await openFocusedTrace.getAttribute('href')
  if (!focusedUrl) {
    throw new Error('Focused trace URL is unavailable')
  }
  await page.goto(focusedUrl)

  // The focused layout fills the viewport, preserves selection, and hides standard controls.
  const viewport = page.viewportSize()
  if (!viewport) {
    throw new Error('Viewport size is unavailable')
  }
  await expect(traceView).toBeVisible()
  await expect(page.getByAltText('Vitest logo')).toBeHidden()
  await expect(traceView.getByTestId('trace-view-title').locator('span')).toHaveText([
    'simple',
    'basic.test.ts',
  ])
  await expect(traceView.getByRole('link', { name: 'Open Trace Viewer in New Tab' })).toBeHidden()
  await expect(traceView.getByRole('button', { name: 'Close Trace Viewer' })).toBeHidden()
  await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByRole('button', { name: 'Another' })).toBeVisible()
  await expect
    .poll(() => traceView.boundingBox())
    .toEqual({
      x: 0,
      y: 0,
      width: viewport.width,
      height: viewport.height,
    })

  // Reloading restores the selected trace step.
  await page.reload()
  await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(traceFrame.getByRole('button', { name: 'Another' })).toBeVisible()
}

function getHashParams(page: Page) {
  const hash = new URL(page.url()).hash
  return Object.fromEntries(new URLSearchParams(hash.split('?')[1]))
}

async function testPersistsResizedTracePanes(page: Page) {
  // Opening a trace renders resizable step list and iframe panes.
  await openExplorerItem(page, 'simple')

  const traceView = page.getByTestId('trace-view')
  const traceSteps = traceView.getByRole('listbox', { name: 'Trace steps' })
  const splitpanes = traceView.locator('.splitpanes').first()
  const splitter = splitpanes.locator('.splitpanes__splitter').first()
  await expect(traceView).toBeVisible()
  await expect(splitter).toBeVisible()

  const initialTraceStepsBox = await traceSteps.boundingBox()
  const traceViewBox = await traceView.boundingBox()
  const splitterBox = await splitter.boundingBox()
  if (!initialTraceStepsBox || !traceViewBox || !splitterBox) {
    throw new Error('Trace split panes are not visible')
  }

  // Resize the step list from its 30% default to roughly 60% and persist both pane sizes.
  expect(initialTraceStepsBox.width).toBeLessThan(traceViewBox.width / 2)
  await page.mouse.move(
    splitterBox.x + splitterBox.width / 2,
    splitterBox.y + splitterBox.height / 2,
  )
  await page.mouse.down()
  await page.mouse.move(
    traceViewBox.x + traceViewBox.width * 0.6,
    splitterBox.y + splitterBox.height / 2,
    { steps: 5 },
  )
  await page.mouse.up()

  // wait for storage update
  await expect.poll(async () => (await getStoredTracePaneSizes(page))?.[0]).toBeGreaterThan(55)
  const expectedTraceStepsBox = await traceSteps.boundingBox()
  if (!expectedTraceStepsBox) {
    throw new Error('Trace steps are not visible')
  }
  // The resize visibly expands the step list without moving it.
  expect(expectedTraceStepsBox).toEqual({
    x: expect.closeTo(initialTraceStepsBox.x, 1),
    y: expect.closeTo(initialTraceStepsBox.y, 1),
    width: expect.any(Number),
    height: expect.closeTo(initialTraceStepsBox.height, 1),
  })
  expect(expectedTraceStepsBox.width).toBeGreaterThan(traceViewBox.width / 2)

  // Reloading repeatedly preserves the resized trace step geometry.
  for (let i = 0; i < 2; i++) {
    await page.reload()
    await expect(traceView).toBeVisible()
    await expect
      .poll(() => traceSteps.boundingBox())
      .toEqual({
        x: expect.closeTo(expectedTraceStepsBox.x, 1),
        y: expect.closeTo(expectedTraceStepsBox.y, 1),
        width: expect.closeTo(expectedTraceStepsBox.width, 1),
        height: expect.closeTo(expectedTraceStepsBox.height, 1),
      })
  }
}

function getStoredTracePaneSizes(page: Page): Promise<number[] | null> {
  return page.evaluate(() => {
    const value = localStorage.getItem('vitest-ui_splitpanes-traceViewSplitSizes')
    return value ? JSON.parse(value) : null
  })
}
