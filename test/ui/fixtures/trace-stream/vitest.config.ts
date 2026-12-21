import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    ui: true,
    coverage: {
      enabled: true,
      reporter: ['html'],
    },
    browser: {
      enabled: true,
      provider: playwright(),
      instances: [
        { browser: 'chromium' },
      ],
      headless: true,
      ui: false,
      traceView: {
        mode: 'on',
      },
      screenshotFailures: false,
    },
  },
})
