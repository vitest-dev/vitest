import type { BrowserTraceData, BrowserTraceEntry } from '@vitest/utils/trace'
import type { Test } from './runner/types'
import { recordArtifact } from './runner/artifact'
import { getCurrentContext, getCurrentTest, isCurrentTestDefinite } from './runner/test-state'

export interface TraceAttempt {
  retry: number
  repeats: number
  startTime: number
  // `.stack` is formatted on first access, so passing attempts never pay for it
  entries: { entry: BrowserTraceEntry; source?: { stack?: string } }[]
}

const attempts = new WeakMap<Test, TraceAttempt>()
// `vi.useFakeRandom()` replaces `Math.random`
const random = Math.random
// `vi.useFakeTimers()` replaces `performance`
const now = performance.now.bind(performance)

export function startTraceAttempt(test: Test, options: { retry: number; repeats: number }): void {
  attempts.set(test, { ...options, startTime: now(), entries: [] })
  const signal = test.context.signal
  signal.addEventListener(
    'abort',
    () => {
      const attempt = attempts.get(test)
      // an abort alone is already shown by the error
      if (attempt?.entries.length) {
        recordTraceEntry(attempt, {
          name: getAbortStepName(test, signal.reason?.name),
          kind: 'lifecycle',
        })
      }
    },
    { once: true },
  )
}

function getAbortStepName(test: Test, errorName: string | undefined): string {
  switch (errorName) {
    case 'TestTimeoutError':
      return `test timed out (${test.timeout}ms)`
    case 'HookTimeoutError':
      return 'hook timed out'
    case 'AroundHookSetupError':
    case 'AroundHookTeardownError':
      return 'aroundEach timed out'
    case 'TestRunAbortError':
      return 'test run cancelled'
    default:
      return errorName ? `test aborted (${errorName})` : 'test aborted'
  }
}

export function getTraceAttempt(test: Test): TraceAttempt | undefined {
  const attempt = attempts.get(test)
  const running = getCurrentContext()?.attempt
  // an attempt that timed out keeps running while the next one starts
  if (
    attempt &&
    running &&
    (running.retry !== attempt.retry || running.repeats !== attempt.repeats)
  ) {
    return undefined
  }
  return attempt
}

export function createTraceRangeId(): string {
  return random().toString(36).slice(2)
}

export function recordTraceEntry(
  attempt: TraceAttempt,
  entry: Omit<BrowserTraceEntry, 'startTime' | 'stack'>,
  source?: { stack?: string },
): void {
  attempt.entries.push({
    entry: { ...entry, startTime: now() - attempt.startTime },
    source,
  })
}

export function startPromiseTraceRange(
  name: string,
  source: Error,
): <T>(promise: Promise<T>) => Promise<T> {
  const test = getCurrentTest()
  const attempt = test && isCurrentTestDefinite() ? getTraceAttempt(test) : undefined
  if (!attempt) {
    return (promise) => promise
  }
  const id = createTraceRangeId()
  recordTraceEntry(attempt, { name, kind: 'expect', range: { id, phase: 'start' } }, source)
  const end = (status: 'pass' | 'fail') =>
    recordTraceEntry(attempt, { name, kind: 'expect', range: { id, phase: 'end' }, status }, source)
  return (promise) => {
    promise.then(
      () => end('pass'),
      () => end('fail'),
    )
    return promise
  }
}

export async function finishTraceAttempt(test: Test): Promise<void> {
  const attempt = attempts.get(test)
  attempts.delete(test)
  // record only failed attempts
  if (!attempt || test.result?.state !== 'fail' || !attempt.entries.length) {
    return
  }
  recordTraceEntry(
    attempt,
    { name: 'vitest:onAfterRetryTask', kind: 'lifecycle', status: 'fail' },
    // TODO: errors accumulate across attempts, so a retry gets the first attempt's error (#12402)
    test.result.errors?.[0],
  )
  // locations are resolved in the main process, like error stacks
  const entries = attempt.entries.map(({ entry, source }) => ({
    ...entry,
    stack: source?.stack,
  }))
  const data: BrowserTraceData = { retry: attempt.retry, repeats: attempt.repeats, entries }
  await recordArtifact(test, { type: 'internal:browserTrace', data })
}
