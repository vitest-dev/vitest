import type { Environment } from 'vitest/runtime'

export default <Environment>{
  name: '@vitest-test/scoped-env',
  viteEnvironment: 'ssr',
  setup(global) {
    global.testEnvironment = '@vitest-test/scoped-env'
    return {
      teardown() {
        delete global.testEnvironment
      },
    }
  },
}
