import type { TaskResultAttempt, Test } from '../../../runtime/runner/types'
import type { Vitest } from '../../core'
import { pathToFileURL } from 'node:url'
import { getTraceAttemptKey } from '@vitest/utils/trace'
import { resolve } from 'pathe'
import { getUiUrl } from '../../uiUrl'
import { getAttemptTrace } from './trace-timeline'

export function getTraceViewerUrl(
  ctx: Vitest,
  test: Test,
  attempt: TaskResultAttempt,
): string | undefined {
  // traces of Node.js tests have no page snapshots
  if (!ctx.getProjectByName(test.file.projectName || '').isBrowserEnabled()) {
    return
  }
  const trace = getAttemptTrace(test, attempt)
  const url = trace && getReportUrl(ctx)
  if (!url) {
    return
  }
  const params = new URLSearchParams({
    file: test.file.id,
    test: test.id,
    traceAttempt: getTraceAttemptKey(trace),
    // the last step always has a snapshot of the page
    traceStep: String(trace.entries.length - 1),
    layout: 'trace',
  })
  url.hash = `/?${params}`
  return url.href
}

function getReportUrl(ctx: Vitest): URL | undefined {
  // the server is closed after the run without the watch mode
  const uiUrl = ctx.shouldKeepServer() ? getUiUrl(ctx) : undefined
  if (uiUrl) {
    return uiUrl
  }
  for (const reporter of ctx.config.reporters) {
    if (!Array.isArray(reporter) || reporter[0] !== 'html') {
      continue
    }
    const options = reporter[1]
    // other HTML reports can't be opened without a server
    if ('singleFile' in options && options.singleFile) {
      const outputDir =
        'outputDir' in options && typeof options.outputDir === 'string' && options.outputDir
      return pathToFileURL(resolve(ctx.config.root, outputDir || '.vitest', 'index.html'))
    }
  }
}
