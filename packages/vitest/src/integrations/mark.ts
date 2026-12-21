import type { BrowserTraceEntryKind, BrowserTraceEntryStatus } from '@vitest/utils/trace'
import {
  createTraceRangeId,
  getCurrentTraceAttempt,
  recordTraceEntry,
} from '../runtime/trace-timeline'
import { getWorkerState } from '../runtime/utils'

export type TraceEntryKind = BrowserTraceEntryKind

export interface MarkOptions {
  /**
   * Optional stack string used to resolve marker location.
   * Useful for wrapper libraries that need to forward the end-user callsite.
   */
  stack?: string

  /**
   * Optional marker kind that's used to categorize the marker in the trace viewer.
   * @default 'mark'
   */
  kind?: TraceEntryKind
}

export interface Mark {
  (name: string, options?: MarkOptions): Promise<void>
  <T>(name: string, body: () => T | Promise<T>, options?: MarkOptions): Promise<T>
}

export const mark: Mark = (
  name: string,
  bodyOrOptions?: MarkOptions | (() => unknown),
  options?: MarkOptions,
): Promise<any> => {
  const browserMark = getWorkerState().mark
  if (browserMark) {
    return browserMark(name, bodyOrOptions as any, options)
  }
  const source = new Error('STACK_TRACE_ERROR')
  const attempt = getCurrentTraceAttempt()
  if (typeof bodyOrOptions !== 'function') {
    if (attempt) {
      const { stack, kind = 'mark' } = bodyOrOptions ?? {}
      recordTraceEntry(attempt, { name, kind }, withStack(source, stack))
    }
    return Promise.resolve()
  }
  if (!attempt) {
    return (async () => bodyOrOptions())()
  }
  const { stack, kind = 'mark' } = options ?? {}
  const id = createTraceRangeId()
  const entrySource = withStack(source, stack)
  const end = (status: BrowserTraceEntryStatus) =>
    recordTraceEntry(attempt, { name, kind, range: { id, phase: 'end' }, status }, entrySource)
  recordTraceEntry(attempt, { name, kind, range: { id, phase: 'start' } }, entrySource)
  return (async () => {
    try {
      const result = await bodyOrOptions()
      end('pass')
      return result
    } catch (error) {
      end('fail')
      throw error
    }
  })()
}

function withStack(source: Error, stack: string | undefined): Error {
  if (stack !== undefined) {
    source.stack = stack
  }
  return source
}
