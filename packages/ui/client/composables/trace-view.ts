import type {
  BrowserTraceData,
  BrowserTraceEntry,
  NormalizedBrowserTraceData,
} from '@vitest/utils/trace'
import type { RunnerTestCase, TestArtifact } from 'vitest'
import { getTraceAttemptKey, groupTraceAttempts } from '@vitest/utils/trace'
import { useElementSize, useLocalStorage } from '@vueuse/core'
import { computed, ref, shallowRef, watch } from 'vue'
import { getProjectConfigByName } from '~/utils/task'
import { getRepeatSeed } from '../../../vitest/src/utils/random.ts'
import { formatAttemptLabel, getRepeatRun } from '../../../vitest/src/utils/tasks.ts'
import { iframeRunning, iframeTest } from './browser'
import { browserState, client, config, selectedTask } from './client'
import { clickOnTask, detailsPosition } from './navigation'
import { layoutMode, selectedTest, selectedTraceAttempt, selectedTraceStep } from './params'

interface TraceSelection {
  test: RunnerTestCase
  attemptKey?: string
  selectedStepIndex: number | 'live'
}

export interface TraceEditorMarker {
  file: string
  line: number
  stepIndex: number
  entry: BrowserTraceEntry
  active?: boolean
}

const activeTraceView = ref<TraceSelection>()

const runnerTest = computed(() => {
  const current = iframeTest.value
  const task = current && client.state.idMap.get(current.testId)
  return task?.type === 'test' ? task : undefined
})

const runnerTrace = computed(() => {
  const test = runnerTest.value
  const attemptKey = iframeTest.value?.attemptKey
  if (!test || !attemptKey || layoutMode.value === 'trace') {
    return
  }
  // A passing retry in failure-only mode has no recording of its own.
  if (getTraceData(test.artifacts).some((trace) => getTraceAttemptKey(trace) === attemptKey)) {
    return { test, attemptKey, selectedStepIndex: 'live' } satisfies TraceSelection
  }
})

// The provider needs the tester visible and able to receive input for the whole run.
export const visibleTraceView = computed(() => {
  if (iframeRunning.value) {
    return runnerTrace.value
  }
  if (activeTraceView.value || selectedTask.value?.type === 'test') {
    return activeTraceView.value
  }
  return runnerTrace.value
})

export const showingLiveBrowser = computed(
  () => !visibleTraceView.value || visibleTraceView.value.selectedStepIndex === 'live',
)

export const showTraceSelectorHighlight = useLocalStorage(
  'vitest-ui_trace-selector-highlight',
  true,
)

function getTraceData(artifacts: TestArtifact[]) {
  return artifacts.flatMap((artifact) =>
    artifact.type === 'internal:browserTrace' ? [artifact.data as BrowserTraceData] : [],
  )
}

const activeTraceTest = computed(() => visibleTraceView.value?.test)
export const activeTraceAttempts = computed(() =>
  groupTraceAttempts(getTraceData(activeTraceTest.value?.artifacts ?? [])),
)
export const selectedTrace = computed<NormalizedBrowserTraceData | undefined>(() => {
  const key = visibleTraceView.value?.attemptKey
  const attempts = activeTraceAttempts.value
  return key ? attempts.get(key) : attempts.values().next().value
})
export const selectedTraceEntry = computed(() => {
  const index = visibleTraceView.value?.selectedStepIndex
  return typeof index === 'number' ? selectedTrace.value?.entries[index] : undefined
})

export const hasLiveStep = computed(() => {
  const selection = visibleTraceView.value
  const live = runnerTrace.value
  return (
    showingLiveBrowser.value ||
    (!!live && selection?.test === live.test && selection.attemptKey === live.attemptKey)
  )
})

export function getTraceEditorMarkersForFile(file: string): TraceEditorMarker[] {
  return getTraceEditorMarkers(selectedTrace.value?.entries ?? [])
    .filter((marker) => marker.file === file)
    .map((marker) => ({
      ...marker,
      active: marker.stepIndex === visibleTraceView.value?.selectedStepIndex,
    }))
}

function getTraceEditorMarkers(entries: BrowserTraceEntry[]): TraceEditorMarker[] {
  const markers: TraceEditorMarker[] = []
  const seen = new Set<string>()

  for (const [stepIndex, entry] of entries.entries()) {
    const location = entry.location
    if (!location) {
      continue
    }

    const key = `${location.file}:${location.line}`
    if (seen.has(key)) {
      continue
    }

    seen.add(key)
    markers.push({
      file: location.file,
      line: location.line,
      stepIndex,
      entry,
    })
  }

  return markers
}

export function getTraceEntryClass(entry: BrowserTraceEntry) {
  if (entry.range?.phase === 'start') {
    return 'text-warn'
  }
  if (entry.status === 'fail') {
    return 'text-fail'
  }
  if (entry.kind === 'action') {
    return 'text-$blue'
  }
  if (entry.kind === 'expect') {
    return 'text-pass'
  }
  if (entry.kind === 'mark') {
    return 'text-warn'
  }
  return 'text-muted'
}

export function openTrace(test: RunnerTestCase) {
  if (activeTraceView.value?.test !== test) {
    const live = runnerTrace.value
    setActiveTrace(live?.test === test ? live : { test, selectedStepIndex: 0 })
  }
}

function setActiveTrace(selection: TraceSelection) {
  if (!browserState && !activeTraceView.value) {
    detailsPosition.value = 'bottom'
  }
  activeTraceView.value = selection
  selectedTraceAttempt.value = selection.attemptKey ?? null
  selectedTraceStep.value = selection.selectedStepIndex
}

export function closeTrace() {
  activeTraceView.value = undefined
  selectedTraceAttempt.value = null
  selectedTraceStep.value = null
}

export function returnToLiveBrowser() {
  if (runnerTest.value) {
    clickOnTask(runnerTest.value)
  }
  if (runnerTrace.value) {
    setActiveTrace(runnerTrace.value)
  } else {
    closeTrace()
  }
}

// Following the runner shouldn't navigate the explorer until a recording is inspected.
function inspectTrace() {
  if (iframeRunning.value) {
    return
  }
  const selection = visibleTraceView.value
  if (selection && !activeTraceView.value) {
    clickOnTask(selection.test)
  }
  return selection
}

export function selectActiveTraceStep(index: TraceSelection['selectedStepIndex']) {
  const selection = inspectTrace()
  if (selection) {
    setActiveTrace({ ...selection, selectedStepIndex: index })
  }
}

export function selectActiveTraceAttempt(attemptKey: string) {
  const selection = inspectTrace()
  if (selection) {
    const live = runnerTrace.value
    setActiveTrace({
      ...selection,
      attemptKey,
      selectedStepIndex:
        live?.test === selection.test && live.attemptKey === attemptKey ? 'live' : 0,
    })
  }
}

// Resolve the URL-selected task only when it can be shown in the trace view.
const selectedTestTask = computed(() => {
  const test = selectedTest.value ? client.state.idMap.get(selectedTest.value) : undefined
  return test?.type === 'test' && hasTraceView(test) ? test : undefined
})

// Open/close only on selected-test navigation so the close button can clear the
// trace view without being auto-opened again for the same selected test.
// Flush synchronously so traceStep is set before the URL is updated.
// Vueuse URL watcher pauses while writing and would otherwise miss the change.
watch(
  selectedTest,
  (testId) => {
    if (testId) {
      const test = selectedTestTask.value
      if (test) {
        // Auto-open trace view when selecting a trace-enabled test.
        openTrace(test)
        return
      }
    }

    // Close trace view when navigation moves away from a trace-enabled test.
    closeTrace()
  },
  { flush: 'sync' },
)

// Keep an explicitly selected test attached to its own attempt when the runner moves on.
watch(runnerTrace, (live, previous) => {
  const active = activeTraceView.value
  if (!active) {
    return
  }
  if (live?.test === active.test && active.attemptKey !== live.attemptKey) {
    setActiveTrace(live)
  } else if (
    previous?.test === active.test &&
    live?.test !== active.test &&
    active.selectedStepIndex === 'live'
  ) {
    const attempts = groupTraceAttempts(getTraceData(active.test.artifacts))
    const count = attempts.get(previous.attemptKey)?.entries.length ?? 0
    setActiveTrace({ ...active, selectedStepIndex: Math.max(0, count - 1) })
  }
})

// A rerun replaces the test object and its recordings.
watch(selectedTestTask, (test) => {
  if (
    test &&
    (activeTraceView.value?.test.id === test.id || iframeTest.value?.testId === test.id)
  ) {
    openTrace(test)
  } else if (!test && browserState) {
    closeTrace()
  }
})

// Outside the browser, 'on' mode opens the viewer before the first step arrives.
function hasTraceView(test: RunnerTestCase): boolean {
  if (test.artifacts.some((artifact) => artifact.type === 'internal:browserTrace')) {
    return true
  }
  if (browserState && layoutMode.value !== 'trace') {
    return false
  }
  const project = getProjectConfigByName(config.value, test.file.projectName)
  const traceView =
    browserState?.config.browser?.traceView ??
    project?.browser.traceView ??
    config.value.browser?.traceView
  return traceView?.mode === 'on'
}

// the seed of `context.random` and `vi.useFakeRandom()` in the attempt of the trace
export function getTraceAttemptSeed(
  test: RunnerTestCase,
  trace: BrowserTraceData,
): string | undefined {
  const attempt = test.result?.attempts?.find(
    ({ retryIndex, repeatIndex }) => retryIndex === trace.retry && repeatIndex === trace.repeats,
  )
  if (attempt) {
    return attempt.seed
  }
  // a repeat that passed on its first run has no attempt in the result
  const repeats = test.result?.repeats
  if (repeats && !trace.retry && repeats.seeded[trace.repeats]) {
    return getRepeatSeed(repeats, trace.repeats)
  }
  return undefined
}

// the labels of the terminal, for example `1st retry` or `replay of 6th repeat`
export function getTraceAttemptLabel(test: RunnerTestCase, trace: BrowserTraceData) {
  if (!trace.retry && getRepeatRun(test.result?.repeats, trace.repeats).repeat === 0) {
    return ''
  }
  const label = formatAttemptLabel(test, trace.retry, trace.repeats)
  return label.charAt(0).toUpperCase() + label.slice(1)
}

// Restore trace URL state once its selected test becomes available.
export function initializeTraceView() {
  const attemptKey = selectedTraceAttempt.value
  const step = selectedTraceStep.value
  if (!selectedTest.value || (attemptKey == null && step == null)) {
    return
  }

  const restoreTrace = () => {
    const test = selectedTestTask.value
    if (!test) {
      return false
    }

    const attempts = groupTraceAttempts(getTraceData(test.artifacts))
    const selectedAttemptKey =
      attemptKey != null && attempts.has(attemptKey) ? attemptKey : undefined
    const attempt = selectedAttemptKey
      ? attempts.get(selectedAttemptKey)
      : attempts.values().next().value
    const selectedStepIndex = parseTraceStep(step, attempt?.entries.length ?? 0)
    setActiveTrace({
      test,
      attemptKey: selectedAttemptKey,
      selectedStepIndex,
    })
    return true
  }

  if (!restoreTrace()) {
    watch(selectedTestTask, restoreTrace, { once: true })
  }
}

function parseTraceStep(value: unknown, entryCount: number): number {
  if (value === 'live') {
    return Math.max(0, entryCount - 1)
  }
  const step = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(step) && step >= 0 && step < entryCount ? step : 0
}

const ZOOM_LEVELS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2]
// With no manual zoom, frame the recording like the live browser.
const traceZoomLevel = useLocalStorage('vitest-ui_trace-zoom', 0, { writeDefaults: false })
const traceZoomFitContainer = shallowRef<HTMLElement>()
const previewSize = useElementSize(traceZoomFitContainer)
const fitLevel = computed(() => {
  const viewport = selectedTraceEntry.value?.snapshot?.viewport
  if (!viewport || !previewSize.width.value || !previewSize.height.value) {
    return 1
  }
  return Math.min(
    previewSize.width.value / viewport.width,
    previewSize.height.value / viewport.height,
    1,
  )
})

export function useTraceZoom() {
  const autoFit = browserState && layoutMode.value !== 'trace'
  const level = computed(() => traceZoomLevel.value || (autoFit ? fitLevel.value : 1))
  const percent = computed(() => `${Math.round(level.value * 100)}%`)
  const nextIn = computed(() => ZOOM_LEVELS.find((l) => l > level.value + 1e-3))
  const nextOut = computed(() => ZOOM_LEVELS.findLast((l) => l < level.value - 1e-3))

  function zoomIn() {
    traceZoomLevel.value = nextIn.value ?? level.value
  }

  function zoomOut() {
    traceZoomLevel.value = nextOut.value ?? level.value
  }

  function resetZoom() {
    traceZoomLevel.value = 1
  }

  function fit() {
    traceZoomLevel.value = autoFit ? 0 : fitLevel.value
  }

  function setFitContainer(el: unknown) {
    traceZoomFitContainer.value = el instanceof HTMLElement ? el : undefined
  }

  return { level, percent, nextIn, nextOut, zoomIn, zoomOut, resetZoom, fit, setFitContainer }
}

const traceSnapshotViewMode = useLocalStorage<'dom' | 'aria'>(
  'vitest-ui_trace-snapshot-view-mode',
  'dom',
)

export function useTraceSnapshotViewMode() {
  const snapshotViewMode = traceSnapshotViewMode
  const hasAriaSnapshot = computed(
    () => !!selectedTrace.value?.entries.some((entry) => entry.snapshot?.ariaSnapshot != null),
  )
  const showAriaSnapshot = computed(
    () => snapshotViewMode.value === 'aria' && hasAriaSnapshot.value,
  )
  return { snapshotViewMode, hasAriaSnapshot, showAriaSnapshot }
}
