import { toRef, useUrlSearchParams } from '@vueuse/core'

export interface Params {
  // File.id
  file: string
  // Replaces the standard UI with a full-page trace view
  layout: null | 'trace'
  view: null | 'graph' | 'editor' | 'console'
  line: null | number
  // Task.id of either Test or Suite (but not File)
  test: null | string
  column: null | number
  traceAttempt: null | string
  traceStep: null | number | 'live'
}

export const params = useUrlSearchParams<Params>('hash', {
  initialValue: {
    file: '',
    layout: null,
    view: null,
    line: null,
    test: null,
    column: null,
    traceAttempt: null,
    traceStep: null,
  },
})

export const activeFileId = toRef(params, 'file')
export const layoutMode = toRef(params, 'layout')
export const viewMode = toRef(params, 'view')
export const lineNumber = toRef(params, 'line')
export const columnNumber = toRef(params, 'column')
export const selectedTest = toRef(params, 'test')
export const selectedTraceAttempt = toRef(params, 'traceAttempt')
export const selectedTraceStep = toRef(params, 'traceStep')
