<script setup lang="ts">
import type { TraceSelection } from '~/composables/trace-view'
import { useElementSize } from '@vueuse/core'
import { computed, useTemplateRef } from 'vue'
import CopyButton from '~/components/CopyButton.vue'
import IconButton from '~/components/IconButton.vue'
import { getFailureReport } from '~/composables/failures'
import { layoutMode, params } from '~/composables/params'
import {
  closeTrace,
  getSelectedTrace,
  getTraceAttemptLabel,
  getTraceAttemptMap,
  getTraceAttemptSeed,
  selectActiveTraceAttempt,
  showTraceSelectorHighlight,
  useTraceSnapshotViewMode,
} from '~/composables/trace-view'
import { getNames } from '../../../../vitest/src/utils/tasks.ts'
import TraceView from './TraceView.vue'
import TraceZoomControl from './TraceZoomControl.vue'

const props = defineProps<{
  selection: TraceSelection
}>()

const { width } = useElementSize(useTemplateRef('pane'))
const trace = computed(() => getSelectedTrace(props.selection))
const attemptLabel = computed(() =>
  trace.value ? getTraceAttemptLabel(props.selection.test, trace.value) : '',
)
const attemptSeed = computed(() =>
  trace.value ? getTraceAttemptSeed(props.selection.test, trace.value) : undefined,
)
const replayCommand = computed(
  () =>
    getFailureReport(props.selection.test)?.failedSeeds.find(
      ({ seed }) => seed === attemptSeed.value,
    )?.command,
)
const viewport = computed(
  () => trace.value?.entries[props.selection.selectedStepIndex]?.snapshot?.viewport,
)
const { snapshotViewMode, hasAriaSnapshot, showAriaSnapshot } = useTraceSnapshotViewMode(
  () => trace.value,
)
const traceAttempts = computed(() =>
  [...getTraceAttemptMap(props.selection.test.artifacts)].map(([key, trace]) => ({
    key,
    label: getTraceAttemptLabel(props.selection.test, trace) || 'Initial run',
  })),
)
const selectedAttemptKey = computed({
  get: () => props.selection.attemptKey ?? '0:0',
  set: selectActiveTraceAttempt,
})
const ancestorNames = computed(() => getNames(props.selection.test).slice(0, -1).join(' > '))
const traceLayoutPageUrl = computed(() => {
  const url = new URL(globalThis.location.href)
  const focusedParams = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value != null) {
      focusedParams.set(key, String(value))
    }
  }
  focusedParams.set('layout', 'trace')
  url.hash = `/?${focusedParams}`
  return url.href
})
</script>

<template>
  <div ref="pane" data-testid="trace-view" class="trace-view h-full min-h-0 flex flex-col">
    <header
      class="trace-toolbar flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-base bg-header"
    >
      <span class="i-carbon:timeline text-lg text-$accent shrink-0" />
      <div
        v-if="layoutMode === 'trace'"
        data-testid="trace-view-title"
        class="min-w-0 flex-1 truncate text-sm"
      >
        <span class="font-semibold">{{ selection.test.name }}</span>
        <span v-if="ancestorNames" class="ml-2 text-muted font-mono text-xs">{{
          ancestorNames
        }}</span>
      </div>
      <span v-else data-testid="trace-view-title" class="text-sm font-semibold whitespace-nowrap"
        >Trace<span class="viewer-label"> Viewer</span></span
      >
      <span v-if="trace?.entries.length" class="step-count badge text-muted" title="Selected step">
        {{ selection.selectedStepIndex + 1 }} / {{ trace.entries.length }}
      </span>
      <div
        v-if="traceAttempts.length > 1 || attemptLabel || attemptSeed"
        class="attempt flex flex-wrap items-center gap-2"
      >
        <select
          v-if="traceAttempts.length > 1"
          v-model="selectedAttemptKey"
          aria-label="Trace attempt"
          class="preview-control max-w-40"
        >
          <option v-for="attempt in traceAttempts" :key="attempt.key" :value="attempt.key">
            {{ attempt.label }}
          </option>
        </select>
        <span v-else-if="attemptLabel" class="badge text-muted">
          {{ attemptLabel }}
        </span>
        <span
          v-if="attemptSeed"
          class="text-xs font-mono text-muted whitespace-nowrap"
          data-testid="trace-attempt-seed"
        >
          Seed {{ attemptSeed }}
        </span>
        <CopyButton v-if="replayCommand" :text="replayCommand" label="Copy the replay command" />
      </div>
      <div class="trace-tools flex items-center gap-1.5 ml-auto">
        <span
          v-if="viewport && !showAriaSnapshot"
          class="dimensions text-muted text-xs font-mono mr-1 whitespace-nowrap"
        >
          {{ viewport.width }} × {{ viewport.height }}
        </span>
        <select
          v-if="hasAriaSnapshot"
          v-model="snapshotViewMode"
          aria-label="Trace snapshot view"
          class="preview-control"
        >
          <option value="dom">DOM</option>
          <option value="aria">ARIA</option>
        </select>
        <TraceZoomControl v-if="trace" :disabled="showAriaSnapshot || !viewport" />
        <label
          v-tooltip.bottom="'Highlight the selected element'"
          class="highlight-toggle preview-control relative select-none"
        >
          <input
            v-model="showTraceSelectorHighlight"
            aria-label="Show highlight"
            type="checkbox"
            class="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
            :disabled="showAriaSnapshot || !viewport"
          />
          <span class="i-carbon:select-window text-base" />
          <span class="highlight-label">Highlight</span>
        </label>
        <span v-if="layoutMode !== 'trace'" class="h-4 border-l border-base mx-0.5" />
        <a
          v-if="layoutMode !== 'trace'"
          v-tooltip.bottom="'Open Trace Viewer in New Tab'"
          :href="traceLayoutPageUrl"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open Trace Viewer in New Tab"
          class="w-1.4em h-1.4em flex op70 rounded hover:bg-active hover:op100"
        >
          <span class="i-carbon:launch m-auto block" />
        </a>
        <IconButton
          v-if="layoutMode !== 'trace'"
          v-tooltip.bottom="'Close Trace Viewer'"
          title="Close Trace Viewer"
          icon="i-carbon:close"
          @click="closeTrace()"
        />
      </div>
    </header>
    <TraceView
      v-if="trace"
      :trace="trace"
      :selection="selection"
      :stacked="width > 0 && width < 540"
    />
    <div v-else class="preview-canvas grid place-items-center text-sm text-muted">
      No trace found
    </div>
  </div>
</template>

<style scoped>
.trace-view {
  container-type: inline-size;
}

.trace-toolbar {
  min-height: 44px;
  flex-shrink: 0;
}

.highlight-toggle:has(:checked:enabled) {
  color: var(--accent);
  border-color: color-mix(in srgb, currentColor 30%, transparent);
  background: var(--accent-soft);
}

.highlight-toggle:has(:focus-visible) {
  outline: 2px solid var(--accent);
}

.highlight-toggle:has(:disabled) {
  opacity: 0.45;
}

@container (max-width: 820px) {
  .dimensions {
    display: none;
  }

  .attempt {
    order: 1;
    width: 100%;
  }
}

@container (max-width: 555px) {
  .trace-toolbar {
    padding-inline: 8px;
    gap: 6px;
  }

  .step-count,
  .highlight-label {
    display: none;
  }

  .trace-tools {
    gap: 4px;
  }
}

@container (max-width: 380px) {
  .viewer-label {
    display: none;
  }
}
</style>
