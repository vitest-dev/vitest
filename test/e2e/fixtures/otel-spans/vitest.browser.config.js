import { appendFileSync } from 'node:fs'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    {
      name: 'otel-span-collector',
      configureServer(server) {
        server.middlewares.use('/__otel_spans', (req, res) => {
          let body = ''
          req.on('data', (chunk) => (body += chunk))
          req.on('end', () => {
            appendFileSync(process.env.OTEL_SPANS_OUT, body + '\n')
            res.end()
          })
        })
      },
    },
  ],
  test: {
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: 'chromium' }],
    },
    openTelemetry: {
      enabled: true,
      sdkPath: './otel.sdk.js',
      browserSdkPath: './otel.browser.sdk.js',
    },
  },
})
