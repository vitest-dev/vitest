import type { BrowserUI } from 'vitest'

/* @__NO_SIDE_EFFECTS__ */
export function getUiAPI(target: Window = window): BrowserUI | undefined {
  // @ts-expect-error not typed global
  return target.__vitest_ui_api__
}
