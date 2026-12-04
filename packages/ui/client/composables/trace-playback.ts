import type { BrowserTraceSnapshot, NormalizedBrowserTraceEntry } from '@vitest/utils/trace'
import { useLocalStorage } from '@vueuse/core'
import { nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'

export const TRACE_PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2, 4]
export const tracePlaybackSpeed = useLocalStorage('vitest-ui_trace-playback-speed', 1)

export interface TracePlaybackPoint {
  x: number
  y: number
}

export interface TracePlaybackCursorState extends TracePlaybackPoint {
  visible: boolean
  duration: number
  pressId: number
  pressDuration: number
  clicks: (TracePlaybackPoint & { id: number; duration: number })[]
}

interface TracePlaybackOptions {
  entries: () => NormalizedBrowserTraceEntry[]
  selectedIndex: () => number
  showStep: (index: number) => void
  // where the element of the displayed snapshot is, for the cursor to move to
  getTargetPoint: () => TracePlaybackPoint | undefined
  viewport: () => { width: number; height: number } | undefined
}

const STEP_DELAY = 700
const CLICK_DELAY = 300
const CLICK_EFFECT_DURATION = 700
const CLICK_COUNTS: Record<string, number> = {
  'vitest:dblClick': 2,
  'vitest:tripleClick': 3,
  'vitest:hover': 0,
}

export function useTracePlayback(options: TracePlaybackOptions) {
  const playing = ref(false)
  // an action's snapshot from before it ran, shown while the cursor clicks
  const snapshot = shallowRef<BrowserTraceSnapshot>()
  const cursor = reactive<TracePlaybackCursorState>({
    x: 0,
    y: 0,
    visible: false,
    duration: 0,
    pressId: 0,
    pressDuration: 0,
    clicks: [],
  })
  let playbackId = 0
  let playbackIndex = -1
  let clickId = 0

  function toggle() {
    if (playing.value) {
      stop()
    } else {
      void start()
    }
  }

  function stop() {
    playbackId++
    playing.value = false
    snapshot.value = undefined
    Object.assign(cursor, { visible: false, pressId: 0, clicks: [] })
  }

  // resolves to false when playback was stopped while waiting
  async function wait(ms: number, id: number) {
    await new Promise((resolve) => setTimeout(resolve, scaleDuration(ms)))
    return id === playbackId
  }

  function showStep(index: number) {
    playbackIndex = index
    options.showStep(index)
  }

  async function start() {
    const id = ++playbackId
    playing.value = true
    const entries = options.entries()
    let index = options.selectedIndex()
    if (index >= entries.length - 1) {
      index = 0
      showStep(0)
      if (!(await wait(STEP_DELAY, id))) {
        return
      }
    }
    while (index < entries.length - 1) {
      index++
      const step = entries[index]
      const before = step.kind === 'action' ? (step.startSnapshot ?? step.snapshot) : undefined
      snapshot.value = before?.selectorIds?.length ? before : undefined
      showStep(index)
      if (snapshot.value) {
        await nextTick()
        const target = options.getTargetPoint()
        if (target && !(await moveCursor(target, CLICK_COUNTS[step.name] ?? 1, id))) {
          return
        }
        snapshot.value = undefined
      }
      if (!(await wait(STEP_DELAY, id))) {
        return
      }
    }
    stop()
  }

  async function moveCursor(target: TracePlaybackPoint, clicks: number, id: number) {
    if (!cursor.visible) {
      const viewport = options.viewport()
      Object.assign(cursor, {
        x: (viewport?.width ?? 0) / 2,
        y: (viewport?.height ?? 0) / 2,
        duration: 0,
        visible: true,
      })
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }
    const distance = Math.hypot(target.x - cursor.x, target.y - cursor.y)
    const moveDelay = Math.min(400 + distance, 1000)
    Object.assign(cursor, { ...target, duration: scaleDuration(moveDelay) })
    if (!(await wait(moveDelay, id))) {
      return false
    }
    for (let i = 0; i < clicks; i++) {
      click(id)
      if (!(await wait(CLICK_DELAY, id))) {
        return false
      }
    }
    return true
  }

  function click(id: number) {
    const effect = {
      id: ++clickId,
      x: cursor.x,
      y: cursor.y,
      duration: scaleDuration(CLICK_EFFECT_DURATION),
    }
    cursor.pressId++
    cursor.pressDuration = scaleDuration(CLICK_DELAY)
    cursor.clicks.push(effect)
    setTimeout(() => {
      if (id === playbackId) {
        cursor.clicks = cursor.clicks.filter((click) => click.id !== effect.id)
      }
    }, effect.duration)
  }

  // stop when something else selects a step, such as a click or the keyboard
  watch(options.selectedIndex, (index) => {
    if (playing.value && index !== playbackIndex) {
      stop()
    }
  })
  watch(options.entries, stop)
  onBeforeUnmount(stop)

  return { playing, snapshot, cursor, toggle }
}

function scaleDuration(ms: number) {
  const speed = tracePlaybackSpeed.value
  return ms / (TRACE_PLAYBACK_SPEEDS.includes(speed) ? speed : 1)
}
