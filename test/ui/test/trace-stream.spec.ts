import type { Vitest } from 'vitest/node'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { PlaywrightBrowserProvider } from '@vitest/browser-playwright'
import { resolve } from 'pathe'
import {
  getExplorerItem,
  openExplorerFileItem,
  openExplorerItem,
  startVitestUi,
  test,
} from './helper'

const root = path.join(import.meta.dirname, '../fixtures/trace-stream')
const gatesDir = path.join(root, 'node_modules/.vitest-e2e')

async function startTraceStream(browserUI: boolean) {
  await rm(gatesDir, { recursive: true, force: true })
  await mkdir(gatesDir, { recursive: true })
  return startVitestUi(
    {
      root,
      watch: true,
      api: { port: 0 },
      ui: !browserUI,
      browser: { ui: browserUI },
      open: false,
      standalone: true,
    },
    { define: { 'import.meta.env.TEST_GATE_FILE': 'true' } },
  )
}

test('live preview in the orchestrator', async () => {
  const { vitest } = await startTraceStream(true)
  try {
    const specs = await vitest.globTestSpecifications(['live.test.ts'])
    const run = vitest.runTestSpecifications(specs)
    const getPage = () => {
      const provider = vitest.projects[0].browser?.provider
      if (provider instanceof PlaywrightBrowserProvider) {
        return provider.pages.values().next().value
      }
    }
    await expect.poll(getPage).toBeDefined()
    const page = getPage()!
    const tester = page.locator('iframe[data-vitest]')
    const counter = tester.contentFrame().getByRole('button')
    const trace = page.getByTestId('trace-view')
    const workspace = page.locator('#details-splitpanes')
    const live = trace.getByRole('option', { name: /Live Preview/ })
    const recorded = trace.getByRole('option', { name: /Render counter/ })
    const replay = trace.frameLocator('iframe[title="Recorded viewport"]')
    await expect(counter).toHaveText('Clicks: 0')
    await expect(page.getByTestId('tests-entry')).toBeHidden()
    await expect(page.getByTestId('btn-run-all')).toBeVisible()
    await expect(trace).toBeVisible()
    expect(await trace.boundingBox()).toEqual(await workspace.boundingBox())
    await expect(trace.getByTestId('trace-view-title')).toHaveText('Trace Viewer')
    await expect(trace.getByTestId('trace-step-name')).toHaveText([
      'Live Preview',
      'Render counter',
    ])
    await expect(live).toHaveAttribute('aria-selected', 'true')
    await expect(recorded).toBeDisabled()
    await writeFile(resolve(gatesDir, 'counter.txt'), 'open')
    await run

    await expect(tester).toBeVisible()
    expect(await trace.boundingBox()).toEqual(await workspace.boundingBox())
    await openExplorerFileItem(page, 'live.test.ts')
    await expect(page.getByTestId('file-detail')).toBeVisible()
    await expect(trace.getByTestId('trace-step-name')).toHaveText([
      'Live Preview',
      'Render counter',
      'click',
      'test finished',
    ])
    const attempts = trace.getByRole('combobox', { name: 'Trace attempt' })
    await expect(attempts).toHaveValue('1:0')
    await expect(live).toHaveAttribute('aria-selected', 'true')
    expect(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).has('test')).toBe(false)
    await expect(counter).toHaveText('Clicks: 1')
    const viewport = trace.getByRole('button', { name: 'Browser viewport' })
    await expect(viewport).toBeVisible()
    await counter.click()
    await expect(counter).toHaveText('Clicks: 2')
    const liveSize = await tester.boundingBox()
    await live.press('ArrowDown')
    await expect(getExplorerItem(page, 'counter')).toHaveAttribute('data-current', 'true')
    await expect(tester).toBeHidden()
    await expect(viewport).toBeHidden()
    await expect(replay.getByRole('button')).toHaveText('Clicks: 0')
    await expect
      .poll(async () => (await replay.owner().boundingBox())?.height)
      .toBeCloseTo(liveSize!.height, 0)
    await trace.getByLabel('Trace snapshot view').selectOption('aria')
    await expect(trace.getByTestId('trace-aria-snapshot')).toHaveText('- button "Clicks: 0"')
    await recorded.press('Home')
    await expect(live).toBeFocused()
    await expect(counter).toHaveText('Clicks: 2')

    const playback = trace.getByTestId('trace-playback-toggle')
    await playback.click()
    await expect(recorded).toHaveAttribute('aria-selected', 'true')
    await expect(trace.getByRole('option', { name: /test finished/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await expect(playback).toHaveText('Play')
    await live.click()
    await expect(counter).toHaveText('Clicks: 2')

    const details = page.getByTestId('file-detail')
    const detailsSize = await details.boundingBox()
    await page.getByRole('button', { name: 'Hide Bottom Panel' }).click()
    await expect(details).toBeHidden()
    await page.getByRole('button', { name: 'Show Bottom Panel' }).click()
    await expect.poll(() => details.boundingBox()).toEqual(detailsSize)
    await page.getByRole('button', { name: 'Switch panel position (right)' }).click()
    await page.getByRole('button', { name: 'Hide Right Panel' }).click()
    await expect(details).toBeHidden()
    await trace.getByRole('button', { name: 'Show Details Panel' }).click()
    await expect(details).toBeVisible()
    await page.getByRole('button', { name: 'Switch panel position (bottom)' }).click()
    await expect.poll(() => details.boundingBox()).toEqual(detailsSize)
    await expect(counter).toHaveText('Clicks: 2')

    await attempts.selectOption('0:0')
    await expect(live).toHaveCount(0)
    await expect(tester).toBeHidden()
    await trace.getByLabel('Trace snapshot view').selectOption('dom')
    await attempts.selectOption('1:0')
    await expect(live).toHaveAttribute('aria-selected', 'true')
    await openExplorerItem(page, 'previous test')
    await expect(trace.getByTestId('trace-view-title')).toHaveText('Trace Viewer')
    await expect(live).toHaveCount(0)
    await expect(replay.getByText('Previous page')).toBeVisible()
    await trace.getByRole('button', { name: 'Return to Live Preview' }).click()
    await expect(live).toHaveAttribute('aria-selected', 'true')
    await expect(counter).toHaveText('Clicks: 2')

    await page.getByRole('button', { name: 'Show dashboard' }).click()
    await expect(page.getByTestId('tests-entry')).toBeVisible()
    await expect(trace).toBeHidden()
    await page.getByRole('button', { name: 'Show coverage' }).click()
    const coverage = page
      .frameLocator('#vitest-ui-coverage')
      .getByRole('heading', { name: 'All files' })
    await expect(coverage).toBeVisible()
    await expect(trace).toBeHidden()
    await expect(tester).toBeAttached()
    await page.getByRole('button', { name: 'Show Trace Viewer' }).click()
    await expect(counter).toHaveText('Clicks: 2')
    expect(await trace.boundingBox()).toEqual(await workspace.boundingBox())
    await openExplorerItem(page, 'counter')
    await expect(counter).toHaveText('Clicks: 2')
    await recorded.click()
    await page.getByRole('button', { name: 'Show coverage' }).click()
    await rm(resolve(gatesDir, 'counter.txt'))
    const rerun = vitest.runTestSpecifications(specs)
    await expect(live).toHaveAttribute('aria-selected', 'true')
    await expect(counter).toBeVisible()
    await expect(page.locator('#vitest-ui-coverage')).toBeHidden()
    expect(await trace.boundingBox()).toEqual(await workspace.boundingBox())
    await writeFile(resolve(gatesDir, 'counter.txt'), 'open')
    await rerun
    await expect(trace).toBeHidden()
    await expect(coverage).toBeVisible()
    await openExplorerItem(page, 'counter')
    await expect(live).toHaveAttribute('aria-selected', 'true')
    await expect(counter).toHaveText('Clicks: 1')
  } finally {
    await vitest.close()
    await rm(gatesDir, { recursive: true, force: true })
  }
})

test.describe('trace stream', () => {
  let vitest: Vitest | undefined
  let baseURL: string

  test.beforeAll(async () => {
    const server = await startTraceStream(false)
    vitest = server.vitest
    baseURL = server.url
  })

  test.afterAll(async () => {
    await vitest?.close()
    await rm(gatesDir, { recursive: true, force: true })
  })

  test('basic', async ({ page }) => {
    await page.goto(baseURL)

    // start test
    const runPromise = vitest!.runTestSpecifications(
      await vitest!.globTestSpecifications(['basic.test.ts']),
    )

    const testItem = getExplorerItem(page, 'simple')
    await expect(testItem).toBeVisible()

    // click test case in explore to open trace view
    const traceView = page.getByTestId('trace-view')
    await expect(traceView).not.toBeVisible()
    await testItem.click()
    await expect(traceView).toBeVisible()

    const traceSteps = traceView.getByTestId('trace-step')
    const traceStepNames = traceView.getByTestId('trace-step-name')

    // traces progress up-to `render-a`
    await expect.poll(() => traceStepNames.allInnerTexts()).toEqual(['render-a'])

    // first step is selected by default
    await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')

    // progresses up-to `render-b`
    await writeFile(resolve(gatesDir, 'b.txt'), 'open')
    await expect.poll(() => traceStepNames.allInnerTexts()).toEqual(['render-a', 'render-b'])

    // select next step
    await traceStepNames.nth(1).click()
    await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')

    // continue test and wait for finishes
    await writeFile(resolve(gatesDir, 'c.txt'), 'open')
    await runPromise
    await expect
      .poll(() => traceStepNames.allInnerTexts())
      .toEqual(['render-a', 'render-b', 'render-c', 'test finished'])
    // last selected step is preserved
    await expect(traceSteps.nth(1)).toHaveAttribute('aria-selected', 'true')

    // re-run and verify trace view is cleared
    await rm(gatesDir, { recursive: true, force: true })
    await mkdir(gatesDir, { recursive: true })
    const rerunPromise = vitest!.runTestSpecifications(
      await vitest!.globTestSpecifications(['basic.test.ts']),
    )
    await expect.poll(() => traceStepNames.allInnerTexts()).toEqual(['render-a'])
    await expect(traceSteps.nth(0)).toHaveAttribute('aria-selected', 'true')
    await writeFile(resolve(gatesDir, 'b.txt'), 'open')
    await writeFile(resolve(gatesDir, 'c.txt'), 'open')
    await expect
      .poll(() => traceStepNames.allInnerTexts())
      .toEqual(['render-a', 'render-b', 'render-c', 'test finished'])
    await rerunPromise
  })

  test('expect.element range', async ({ page }) => {
    await page.goto(baseURL)

    // start test
    const runPromise = vitest!.runTestSpecifications(
      await vitest!.globTestSpecifications(['range.test.ts']),
    )

    const testItem = getExplorerItem(page, 'expect')
    await expect(testItem).toBeVisible()

    const traceView = page.getByTestId('trace-view')
    await expect(traceView).not.toBeVisible()
    await testItem.click()
    await expect(traceView).toBeVisible()

    const traceSteps = traceView.getByTestId('trace-step')
    const traceStepNames = traceView.getByTestId('trace-step-name')

    // first expect.element range is shown as in-progress
    await expect.poll(() => traceStepNames.allInnerTexts()).toEqual(['toBeVisible'])
    await expect(traceSteps.nth(0)).toHaveAttribute('data-test-range', 'start')

    // completing the first gate resolves the first range
    await writeFile(resolve(gatesDir, 'expect-b.txt'), 'open')
    await expect(traceSteps.nth(0)).toHaveAttribute('data-test-range', 'end')

    // next expect.element range starts while polling continues
    await expect
      .poll(() => traceStepNames.allInnerTexts())
      .toEqual(['toBeVisible', 'toHaveAttribute'])
    await expect(traceSteps.nth(1)).toHaveAttribute('data-test-range', 'start')

    // completing the final gate records the end marker and test result
    await writeFile(resolve(gatesDir, 'expect-c.txt'), 'open')
    await runPromise

    await expect
      .poll(() => traceStepNames.allInnerTexts())
      .toEqual(['toBeVisible', 'toHaveAttribute', 'test finished'])
  })

  test('nested range', async ({ page }) => {
    await page.goto(baseURL)

    const runPromise = vitest!.runTestSpecifications(
      await vitest!.globTestSpecifications(['nested.test.ts']),
    )

    const testItem = getExplorerItem(page, 'nested')
    await expect(testItem).toBeVisible()

    const traceView = page.getByTestId('trace-view')
    await expect(traceView).not.toBeVisible()
    await testItem.click()
    await expect(traceView).toBeVisible()

    const traceSteps = traceView.getByTestId('trace-step')
    const traceStepNames = traceView.getByTestId('trace-step-name')

    await expect.poll(() => traceStepNames.allInnerTexts()).toEqual(['Outer group', 'Outer mark'])
    await expect(traceSteps.nth(0)).toHaveAttribute('data-test-range', 'start')

    await writeFile(resolve(gatesDir, 'nested-inner.txt'), 'open')
    await expect
      .poll(() => traceStepNames.allInnerTexts())
      .toEqual(['Outer group', 'Outer mark', 'Inner group', 'Inner mark', 'toBeVisible'])
    await expect(traceSteps.nth(0)).toHaveAttribute('data-test-range', 'start')
    await expect(traceSteps.nth(2)).toHaveAttribute('data-test-range', 'start')
    await expect(traceSteps.nth(4)).toHaveAttribute('data-test-range', 'start')

    await writeFile(resolve(gatesDir, 'nested-leaf.txt'), 'open')
    await expect
      .poll(() => traceStepNames.allInnerTexts())
      .toEqual(['Outer group', 'Outer mark', 'Inner group', 'Inner mark', 'toBeVisible'])
    await expect(traceSteps.nth(2)).toHaveAttribute('data-test-range', 'end')
    await expect(traceSteps.nth(4)).toHaveAttribute('data-test-range', 'end')

    await writeFile(resolve(gatesDir, 'nested-sibling.txt'), 'open')
    await runPromise
    await expect
      .poll(() => traceStepNames.allInnerTexts())
      .toEqual([
        'Outer group',
        'Outer mark',
        'Inner group',
        'Inner mark',
        'toBeVisible',
        'Sibling mark',
        'test finished',
      ])
    await expect(traceSteps.nth(0)).toHaveAttribute('data-test-range', 'end')
  })
})
