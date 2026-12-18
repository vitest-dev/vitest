import type { BrowserUI } from 'vitest'
import { getTraceAttemptKey } from '@vitest/utils/trace'
import { nextTick } from 'vue'
import { iframeRunning, iframeTest, viewport } from './browser'
import { browserState, findById } from './client'
import { currentModule, showWorkspace, updateBrowserPanel } from './navigation'
import { activeFileId } from './params'

export const ui: BrowserUI = {
  setCurrentFileId(fileId: string) {
    activeFileId.value = fileId
    currentModule.value = findById(fileId)
    showWorkspace('file')
  },
  setIframeRunning(running) {
    iframeRunning.value = running
  },
  setIframeTest(attempt) {
    iframeTest.value = attempt && {
      testId: attempt.testId,
      attemptKey: getTraceAttemptKey(attempt),
    }
  },
  async setIframeViewport(width: number, height: number) {
    // reset the button before setting a custom viewport
    viewport.value = [width, height]
    if (browserState?.provider === 'webdriverio') {
      updateBrowserPanel()
    }
    await nextTick()
  },
}
