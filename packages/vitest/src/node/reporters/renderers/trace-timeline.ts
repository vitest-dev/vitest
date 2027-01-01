import type {
  BrowserTraceData,
  NormalizedBrowserTraceData,
  NormalizedBrowserTraceEntry,
} from '@vitest/utils/trace'
import type { TaskResultAttempt, Test } from '../../../runtime/runner/types'
import { getTraceAttemptKey, groupTraceAttempts } from '@vitest/utils/trace'
import { relative } from 'pathe'
import c from 'tinyrainbow'
import { getRepeatRun, isSeedReplay } from '../../../utils/tasks'
import { F_TREE_NODE_END, F_TREE_NODE_MIDDLE } from './figures'

interface TimelineRow {
  cells: [name: string, locator: string, start: string, duration: string, location: string]
  status?: 'pass' | 'fail'
}

const MAX_STEPS = 10

export function getAttemptTrace(
  test: Test,
  { retryIndex, repeatIndex }: TaskResultAttempt,
): NormalizedBrowserTraceData | undefined {
  const traces = test.artifacts.flatMap((artifact) =>
    artifact.type === 'vitest:browserTrace' ? [artifact.data as BrowserTraceData] : [],
  )
  return groupTraceAttempts(traces).get(
    getTraceAttemptKey({ retry: retryIndex, repeats: repeatIndex }),
  )
}

export function formatTraceTimeline(
  test: Test,
  resultAttempt: TaskResultAttempt,
  root: string,
): string | undefined {
  const attempt = getAttemptTrace(test, resultAttempt)
  if (!attempt) {
    return
  }

  // the test end is already shown by the error location
  const end = attempt.entries.find((step) => step.name === 'vitest:onAfterRetryTask')
  const visible = attempt.entries.filter((step) => step !== end)
  if (!visible.length) {
    return
  }
  const shown = visible.slice(-MAX_STEPS)
  const prefixes = getTreePrefixes(shown)
  const headerRow: TimelineRow = { cells: ['step', 'locator', 'start', 'duration', 'location'] }
  const rows = [
    headerRow,
    ...shown.map((step, i) => formatStep(step, prefixes[i], root, end?.startTime)),
  ]

  const widths = headerRow.cells.map((_, i) => Math.max(...rows.map((row) => row.cells[i].length)))
  const hasLocator = shown.some((step) => step.element?.locator)
  const lines = rows.map((row) => {
    // the last column is left unpadded so rows have no trailing spaces inside its color codes
    const [name, locator, start, duration, location] = row.cells.map((cell, i) =>
      i === 4 ? cell : i === 2 || i === 3 ? cell.padStart(widths[i]) : cell.padEnd(widths[i]),
    )
    if (row === headerRow) {
      const locatorColumn = hasLocator ? `${locator}  ` : ''
      return c.dim(`  ${name}  ${locatorColumn}${start}  ${duration}  ${location}`)
    }
    const locatorColumn = hasLocator ? `${colorCell(locator, c.cyan)}  ` : ''
    const text = `  ${name}  ${locatorColumn}${start}  ${colorCell(duration)}  ${colorCell(location, c.dim)}`
    return row.status === 'fail' ? c.red(text) : text
  })
  const omitted = visible.length - shown.length
  if (omitted) {
    lines.splice(1, 0, c.dim(`  ... ${omitted} earlier ${omitted === 1 ? 'step' : 'steps'}`))
  }

  const header: string[] = []
  const { example, repeat } = getRepeatRun(test.result?.repeats, attempt.repeats)
  if (attempt.retry) {
    const replay = repeat === 0 ? 'replay of initial run' : 'replay'
    header.push(isSeedReplay(test, attempt.retry) ? replay : `retry ${attempt.retry}`)
  }
  if (example !== undefined) {
    header.push(`example ${example + 1}`)
  } else if (repeat) {
    header.push(`repeat ${repeat}`)
  }
  const title = header.length ? `Trace (${header.join(', ')}):` : 'Trace:'
  return [`\n${title}`, ...lines].join('\n')
}

function getTreePrefixes(steps: NormalizedBrowserTraceEntry[]): string[] {
  const hasNextSibling = steps.map((step, i) => {
    const next = steps.slice(i + 1).find((other) => other.depth <= step.depth)
    return next?.depth === step.depth
  })
  const lastAtDepth: number[] = []
  return steps.map((step, i) => {
    lastAtDepth[step.depth] = i
    if (step.depth === 0) {
      return ''
    }
    let prefix = ''
    for (let level = 1; level < step.depth; level++) {
      prefix += hasNextSibling[lastAtDepth[level]] ? '│   ' : '    '
    }
    return `${prefix}${hasNextSibling[i] ? F_TREE_NODE_MIDDLE : F_TREE_NODE_END} `
  })
}

function formatStep(
  step: NormalizedBrowserTraceEntry,
  prefix: string,
  root: string,
  endTime: number | undefined,
): TimelineRow {
  const location =
    step.location &&
    `${relative(root, step.location.file)}:${step.location.line}:${step.location.column}`
  return {
    cells: [
      `${prefix}${formatStepName(step.name)}`,
      step.element?.locator || '-',
      `+${formatMs(step.startTime)}`,
      formatDuration(step, endTime),
      location || '-',
    ],
    status: step.status,
  }
}

function formatDuration(step: NormalizedBrowserTraceEntry, endTime: number | undefined): string {
  if (step.duration != null) {
    return formatMs(step.duration)
  }
  // a range without an end was still running when the attempt ended
  if (step.range?.phase === 'start' && endTime != null) {
    return `>${formatMs(endTime - step.startTime)}`
  }
  return '-'
}

function colorCell(cell: string, format = (text: string) => text): string {
  return cell.trim() === '-' ? c.dim(cell) : format(cell)
}

function formatMs(ms: number): string {
  return `${Math.round(ms)}ms`
}

function formatStepName(name: string): string {
  return name.startsWith('vitest:') ? name.slice('vitest:'.length) : name
}
