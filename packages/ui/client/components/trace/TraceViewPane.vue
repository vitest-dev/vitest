<script setup lang="ts">
import { useElementSize } from '@vueuse/core'
import { computed, useTemplateRef } from 'vue'
import BrowserViewport from '~/components/BrowserViewport.vue'
import CopyButton from '~/components/CopyButton.vue'
import IconButton from '~/components/IconButton.vue'
import { iframeRunning } from '~/composables/browser'
import { browserState } from '~/composables/client'
import { getFailureReport } from '~/composables/failures'
import { detailsPanelVisible, detailsPosition, workspaceView } from '~/composables/navigation'
import { layoutMode, params } from '~/composables/params'
import {
  activeTraceAttempts,
  closeTrace,
  getTraceAttemptLabel,
  getTraceAttemptSeed,
  hasLiveStep,
  returnToLiveBrowser,
  selectActiveTraceAttempt,
  selectedTrace as trace,
  selectedTraceEntry,
  showTraceSelectorHighlight,
  showingLiveBrowser,
  useTraceSnapshotViewMode,
  visibleTraceView as selection,
} from '~/composables/trace-view'
import { getNames } from '../../../../vitest/src/utils/tasks.ts'
import TraceView from './TraceView.vue'
import TraceZoomControl from './TraceZoomControl.vue'

const emit = defineEmits<{
  (evt: 'toggleDetailsPanel'): void
}>()

const { width } = useElementSize(useTemplateRef('pane'))
const tester = useTemplateRef<HTMLDivElement>('tester-ui')
const attemptLabel = computed(() =>
  trace.value && selection.value ? getTraceAttemptLabel(selection.value.test, trace.value) : '',
)
const attemptSeed = computed(() =>
  trace.value && selection.value
    ? getTraceAttemptSeed(selection.value.test, trace.value)
    : undefined,
)
const replayCommand = computed(
  () =>
    selection.value &&
    getFailureReport(selection.value.test)?.failedSeeds.find(
      ({ seed }) => seed === attemptSeed.value,
    )?.command,
)
const viewport = computed(() => selectedTraceEntry.value?.snapshot?.viewport)
const { snapshotViewMode, hasAriaSnapshot, showAriaSnapshot } = useTraceSnapshotViewMode()
const traceAttempts = computed(() => {
  const test = selection.value?.test
  if (!test) {
    return []
  }
  return [...activeTraceAttempts.value].map(([key, trace]) => ({
    key,
    label: getTraceAttemptLabel(test, trace) || 'Initial run',
  }))
})
const selectedAttemptKey = computed({
  get: () => selection.value?.attemptKey ?? traceAttempts.value[0]?.key,
  set: selectActiveTraceAttempt,
})
const ancestorNames = computed(
  () => selection.value && getNames(selection.value.test).slice(0, -1).join(' > '),
)
const traceLayoutPageUrl = computed(() => {
  const url = new URL(globalThis.location.href)
  const focusedParams = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value != null) {
      focusedParams.set(key, String(value))
    }
  }
  if (selection.value) {
    const { test, attemptKey, selectedStepIndex } = selection.value
    focusedParams.set('file', test.file.id)
    focusedParams.set('test', test.id)
    focusedParams.set('traceStep', String(selectedStepIndex))
    if (attemptKey) {
      focusedParams.set('traceAttempt', attemptKey)
    }
  }
  focusedParams.set('layout', 'trace')
  url.hash = `/?${focusedParams}`
  return url.href
})
</script>

<template>
  <div
    ref="pane"
    :id="browserState ? 'browser-frame' : undefined"
    data-testid="trace-view"
    class="trace-view h-full min-h-0 flex flex-col"
  >
    <header
      class="trace-toolbar flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-base bg-header"
    >
      <span class="i-carbon:timeline text-lg text-$accent shrink-0" />
      <div
        v-if="layoutMode === 'trace' && selection"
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
      <span v-if="!selection || selection.selectedStepIndex === 'live'" class="badge text-$accent"
        >Live</span
      >
      <span
        v-else-if="trace?.entries.length"
        class="step-count badge text-muted"
        title="Selected step"
      >
        {{ selection.selectedStepIndex + 1 }} / {{ trace.entries.length }}
      </span>
      <div
        v-if="traceAttempts.length > 1 || attemptLabel || attemptSeed"
        class="attempt flex flex-wrap items-center gap-2"
      >
        <select
          v-if="traceAttempts.length > 1"
          v-model="selectedAttemptKey"
          :disabled="iframeRunning"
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
        <BrowserViewport v-if="showingLiveBrowser" :container="tester" />
        <template v-else>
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
        </template>
        <IconButton
          v-if="
            layoutMode !== 'trace' &&
            workspaceView === 'file' &&
            detailsPosition === 'right' &&
            !detailsPanelVisible
          "
          v-tooltip.bottom="'Show Details Panel'"
          title="Show Details Panel"
          icon="i-carbon:side-panel-close"
          @click="emit('toggleDetailsPanel')"
        />
        <template v-if="selection && layoutMode !== 'trace'">
          <span class="h-4 border-l border-base mx-0.5" />
          <a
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
            v-if="browserState && !hasLiveStep"
            v-tooltip.bottom="'Return to Live Preview'"
            title="Return to Live Preview"
            icon="i-carbon:application-web"
            @click="returnToLiveBrowser()"
          />
          <IconButton
            v-else-if="!browserState"
            v-tooltip.bottom="'Close Trace Viewer'"
            title="Close Trace Viewer"
            icon="i-carbon:close"
            @click="closeTrace()"
          />
        </template>
      </div>
    </header>
    <TraceView v-if="trace || browserState" :stacked="width > 0 && width < 540">
      <div
        v-if="browserState && layoutMode !== 'trace'"
        v-show="showingLiveBrowser"
        class="preview-canvas h-full"
      >
        <div id="tester-ui" ref="tester-ui">Select a test to run</div>
      </div>
    </TraceView>
    <div v-else class="preview-canvas grid place-items-center text-sm text-muted">
      No trace found
    </div>
  </div>
</template>

<style scoped>
.trace-view {
  container-type: inline-size;
}

#tester-ui {
  height: 100%;
  container-type: size;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: 13px;
}

#tester-ui :deep(iframe) {
  flex: none;
  /* Center the orchestrator's inline scale transform. */
  transform-origin: center !important;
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
