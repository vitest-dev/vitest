/// <reference types="vite/client" />

declare interface Window {
  HTML_REPORT_METADATA?: Promise<Uint8Array>
  HTML_REPORT_COVERAGE?: string
}

declare interface Error {
  VITEST_TEST_NAME?: string
  VITEST_CONTEXT_TASK_TYPE?: 'test' | 'suite'
  VITEST_CONTEXT_TASK_NAME?: string
  VITEST_TEST_PATH?: string
}
