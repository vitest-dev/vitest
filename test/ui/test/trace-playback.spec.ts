import type { Locator, Page } from '@playwright/test'
import type { PreviewServer } from 'vite'
import type { Vitest } from 'vitest/node'
import { expect } from '@playwright/test'
import {
  assertTestCounts,
  getExplorerItem,
  openExplorerItem,
  startHtmlReportPreview,
  startVitestUi,
  test,
} from './helper'

const root = './fixtures/trace-playback'
// only the live run needs the slow stream test
const exclude = ['**/stream.test.ts']

test.describe('ui', () => {
  let vitest: Vitest | undefined
  let baseURL: string

  test.beforeAll(async () => {
    const server = await startVitestUi({ root, watch: true, ui: true, open: false, exclude })
    vitest = server.vitest
    baseURL = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
  })

  test.beforeEach(async ({ page }) => {
    await page.goto(baseURL)
    await assertTestCounts(page, { pass: 7, fail: 0 })
  })

  defineCaseTests()
})

test.describe('html reporter', () => {
  let previewServer: PreviewServer
  let baseURL: string

  test.beforeAll(async () => {
    const server = await startHtmlReportPreview(
      {
        root,
        run: true,
        ui: false,
        reporters: 'html',
        exclude,
        browser: { traceView: { mode: 'on', inlineImages: true } },
      },
      { root, build: { outDir: '.vitest' } },
    )
    previewServer = server.previewServer
    baseURL = `${server.url}/`
  })

  test.afterAll(async () => {
    await previewServer.close()
  })

  test.beforeEach(async ({ page }) => {
    await page.goto(baseURL)
    await assertTestCounts(page, { pass: 7, fail: 0 })
  })

  defineCaseTests()
})

test.describe('live run', () => {
  let vitest: Vitest | undefined
  let baseURL: string

  test.beforeAll(async () => {
    // standalone holds off the run until the test starts it
    const server = await startVitestUi({
      root,
      watch: true,
      ui: true,
      open: false,
      standalone: true,
    })
    vitest = server.vitest
    baseURL = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
  })

  test('playback stops when the next step arrives', async ({ page }) => {
    await page.goto(baseURL)
    const run = vitest!.runTestSpecifications(
      await vitest!.globTestSpecifications(['stream.test.ts']),
    )
    await getExplorerItem(page, 'live stream').click()
    const traceView = page.getByTestId('trace-view')
    const steps = traceView.getByTestId('trace-step')
    await expect.poll(() => steps.count()).toBeGreaterThanOrEqual(3)

    const toggle = traceView.getByTestId('trace-playback-toggle')
    await steps.nth(0).click()
    await expect(toggle).toBeEnabled()
    await toggle.click()
    await expect(toggle).toHaveText('Pause')
    const count = await steps.count()
    await expect.poll(() => steps.count(), { timeout: 3000 }).toBeGreaterThan(count)
    await expect(toggle).toHaveText('Play')
    await run
  })
})

function defineCaseTests() {
  test('pointer actions', async ({ page }) => {
    await openExplorerItem(page, 'pointer actions')
    expect(await readPointerLog(page)).toEqual([
      'pointerdown a 60,35',
      'pointerdown b 320,235',
      'pointerdown b 320,235',
      'dblclick b 320,235',
    ])
    expect(await recordPlayback(page)).toEqual([
      { step: 'click', cursor: [60, 35], clicks: 1 },
      { step: 'dblClick', cursor: [320, 235], clicks: 2 },
      { step: 'hover', cursor: [60, 35], clicks: 0 },
    ])
  })

  test('offscreen target', async ({ page }) => {
    await openExplorerItem(page, 'offscreen target')
    // the provider scrolls the target to the middle of the 340px viewport before clicking
    expect(await readPointerLog(page)).toEqual(['pointerdown far 190,170 scroll=0,845'])
    // the cursor targets the unscrolled position, below the visible area
    expect(await recordPlayback(page)).toEqual([{ step: 'click', cursor: [190, 1015], clicks: 1 }])
  })

  test('element appears late', async ({ page }) => {
    await openExplorerItem(page, 'element appears late')
    expect(await readPointerLog(page)).toEqual(['pointerdown late 190,135'])
    expect(await recordPlayback(page)).toEqual([{ step: 'click', cursor: null, clicks: 0 }])
  })

  test('click position', async ({ page }) => {
    await openExplorerItem(page, 'click position')
    expect(await readPointerLog(page)).toEqual(['pointerdown wide 32,32'])
    expect(await recordPlayback(page)).toEqual([{ step: 'click', cursor: [200, 120], clicks: 1 }])
  })

  test('non-pointer actions', async ({ page }) => {
    await openExplorerItem(page, 'non-pointer actions')
    // no pointer presses, only the wheel event at the box center
    expect(await readPointerLog(page)).toEqual(['wheel box 300,70'])
    expect(await recordPlayback(page)).toEqual([
      { step: 'fill', cursor: [97, 31], clicks: 1 },
      { step: 'clear', cursor: [97, 31], clicks: 1 },
      { step: 'type', cursor: [97, 31], clicks: 1 },
      { step: 'selectOptions', cursor: [41, 70], clicks: 1 },
      { step: 'upload', cursor: [147, 111], clicks: 1 },
      { step: 'wheel', cursor: [300, 70], clicks: 1 },
    ])
  })

  test('drag and drop', async ({ page }) => {
    await openExplorerItem(page, 'drag and drop')
    expect(await readPointerLog(page)).toEqual([
      'pointerdown src 60,60',
      'dragstart src 60,60',
      'drop dst 330,230',
    ])
    expect(await recordPlayback(page)).toEqual([
      { step: 'dragAndDrop', cursor: [60, 60], clicks: 1 },
    ])
  })

  test('keyboard and pointer API', async ({ page }) => {
    await openExplorerItem(page, 'keyboard and pointer API')
    expect(await readPointerLog(page)).toEqual([
      'pointerdown text 96.5,30.5',
      'pointerdown c 320,235',
    ])
    // keyboard and pointer steps have no element, so the cursor stays on the textbox
    expect(await recordPlayback(page)).toEqual([
      { step: 'click', cursor: [97, 31], clicks: 1 },
      { step: 'keyboard', cursor: [97, 31], clicks: 0 },
      { step: 'pointer', cursor: [97, 31], clicks: 0 },
    ])
  })
}

// pointer events recorded by the fixture's `#log`, read from the last step's snapshot
async function readPointerLog(page: Page) {
  const traceView = page.getByTestId('trace-view')
  await traceView.getByTestId('trace-step').last().click()
  const log = traceView.frameLocator('iframe').locator('#log')
  await expect(log).toBeAttached()
  const lines = (await log.textContent())!.trim().split('\n')
  return lines.map((line) => line.replace(' scroll=0,0', ''))
}

interface PlaybackStep {
  step: string
  cursor: [number, number] | null
  clicks: number
}

// plays from the first step at 4x and samples the cursor of each action step, in snapshot pixels
async function recordPlayback(page: Page): Promise<PlaybackStep[]> {
  const traceView = page.getByTestId('trace-view')
  const names = await traceView.getByTestId('trace-step-name').allInnerTexts()
  await traceView.getByTestId('trace-step').first().click()
  // positions don't depend on speed, and 20ms samples still catch every click
  await traceView.getByRole('slider', { name: 'Playback speed' }).fill('4')
  const toggle = traceView.getByTestId('trace-playback-toggle')
  await toggle.click()

  const result = new Map<number, PlaybackStep>()
  while ((await toggle.textContent())?.includes('Pause')) {
    const sample = await samplePlayback(traceView)
    if (sample.index > 0 && names[sample.index] !== 'test finished') {
      const step = result.get(sample.index) ?? {
        step: names[sample.index],
        cursor: null,
        clicks: 0,
      }
      step.cursor = sample.cursor ?? step.cursor
      step.clicks = Math.max(step.clicks, sample.clicks)
      result.set(sample.index, step)
    }
    await page.waitForTimeout(20)
  }
  return [...result.values()]
}

async function samplePlayback(traceView: Locator) {
  return traceView.evaluate((view) => {
    const steps = [...view.querySelectorAll('[data-testid="trace-step"]')]
    const iframe = view.querySelector('iframe')
    const zoom = Number(/scale\(([\d.]+)\)/.exec(iframe?.style.transform ?? '')?.[1] ?? 1)
    const cursor = view.querySelector<HTMLElement>('[data-testid="trace-playback-cursor"]')
    const match = cursor && /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(cursor.style.transform)
    return {
      index: steps.findIndex((step) => step.getAttribute('aria-selected') === 'true'),
      cursor: match
        ? ([Math.round(Number(match[1]) / zoom), Math.round(Number(match[2]) / zoom)] as [
            number,
            number,
          ])
        : null,
      clicks: view.querySelectorAll('[data-testid="trace-playback-click"]').length,
    }
  })
}
