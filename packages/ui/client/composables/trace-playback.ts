import type { NormalizedBrowserTraceEntry } from '@vitest/utils/trace'
import { useLocalStorage } from '@vueuse/core'
import { onBeforeUnmount, ref, watch } from 'vue'

export const TRACE_PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2, 4]
export const tracePlaybackSpeed = useLocalStorage('vitest-ui_trace-playback-speed', 1)

interface TracePlaybackOptions {
  entries: () => NormalizedBrowserTraceEntry[]
  selectedIndex: () => number
  showStep: (index: number) => void
}

const STEP_DELAY = 700

export function useTracePlayback(options: TracePlaybackOptions) {
  const playing = ref(false)
  let playbackId = 0
  let playbackIndex = -1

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
      showStep(index)
      if (!(await wait(STEP_DELAY, id))) {
        return
      }
    }
    stop()
  }

  // stop when something else selects a step, such as a click or the keyboard
  watch(options.selectedIndex, (index) => {
    if (playing.value && index !== playbackIndex) {
      stop()
    }
  })
  watch(options.entries, stop)
  onBeforeUnmount(stop)

  return { playing, toggle }
}

function scaleDuration(ms: number) {
  const speed = tracePlaybackSpeed.value
  return ms / (TRACE_PLAYBACK_SPEEDS.includes(speed) ? speed : 1)
}
