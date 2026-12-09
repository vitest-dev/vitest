import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { instances, provider } from '../../settings.ts'

export default defineConfig({
  experimental: {
    bundledDev: true,
  },
  test: {
    browser: {
      enabled: true,
      provider,
      instances,
    },
  },
  cacheDir: fileURLToPath(new URL('./node_modules/.vite', import.meta.url)),
})
