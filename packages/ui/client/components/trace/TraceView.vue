<script setup lang="ts">
import type { NormalizedBrowserTraceEntry } from '@vitest/utils/trace'
import type { SplitpanesResizedPayload } from 'splitpanes'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { createCache, createMirror, rebuild } from 'rrweb-snapshot'
import { Pane, Splitpanes } from 'splitpanes'
import { computed, ref, useTemplateRef, watch } from 'vue'
import CopyButton from '~/components/CopyButton.vue'
import { iframeRunning } from '~/composables/browser'
import { openLocation } from '~/composables/location'
import { traceViewSplitSizes } from '~/composables/navigation'
import { useTracePlayback } from '~/composables/trace-playback'
import {
  getTraceEntryClass,
  hasLiveStep,
  selectActiveTraceStep,
  selectedTrace as trace,
  selectedTraceEntry as selectedStep,
  showTraceSelectorHighlight,
  showingLiveBrowser,
  useTraceSnapshotViewMode,
  useTraceZoom,
  visibleTraceView as selection,
} from '~/composables/trace-view'
import TracePlaybackControls from './TracePlaybackControls.vue'
import TracePlaybackCursor from './TracePlaybackCursor.vue'

defineProps<{
  stacked: boolean
}>()

const entries = computed(() => trace.value?.entries ?? [])
const { showAriaSnapshot } = useTraceSnapshotViewMode()
const liveStep = useTemplateRef('liveStep')
const steps = useTemplateRef('steps')
const liveStepIndex = -1

if (!CSS.supports('container-type: scroll-state')) {
  useEventListener(steps, 'scroll', () => {
    const s = steps.value
    if (s) {
      s.toggleAttribute('data-scrolled', s.scrollTop > 0)
    }
  })
}

useResizeObserver(liveStep, ([entry]) => {
  // When Live Preview wraps, focused steps need a larger scroll margin to stay below it
  steps.value?.style.setProperty('--live-step-height', `${entry.borderBoxSize[0].blockSize}px`)
})

watch(
  () => entries.value.length,
  () => {
    if (steps.value && iframeRunning.value) {
      steps.value.scrollTop = steps.value.scrollHeight
    }
  },
  { flush: 'post' },
)
const {
  playing,
  snapshot: playbackSnapshot,
  cursor,
  toggle: togglePlayback,
} = useTracePlayback({
  entries: () => entries.value,
  selectedIndex: () => {
    const index = selection.value?.selectedStepIndex
    return typeof index === 'number' ? index : liveStepIndex
  },
  showStep: onSelectStep,
  getTargetPoint,
  viewport: getViewport,
})
const displayedSnapshot = computed(() => playbackSnapshot.value ?? selectedStep.value?.snapshot)

const iframeEl = ref<HTMLIFrameElement>()
const iframeSandbox = computed(() => {
  // Canvas replay needs scripts for rrweb's image.onload -> drawImage path,
  // but allow-same-origin + allow-scripts gives replayed app HTML more capability.
  return trace.value?.recordCanvas ? 'allow-same-origin allow-scripts' : 'allow-same-origin'
})

const { level: zoomLevel, setFitContainer } = useTraceZoom()
const viewport = computed(() => displayedSnapshot.value?.viewport)
const scaledViewportStyle = computed(() =>
  viewport.value
    ? {
        width: `${Math.floor(viewport.value.width * zoomLevel.value)}px`,
        height: `${Math.floor(viewport.value.height * zoomLevel.value)}px`,
      }
    : undefined,
)

function onSelectStep(index: number) {
  if (
    !selection.value ||
    iframeRunning.value ||
    (index === liveStepIndex && showingLiveBrowser.value)
  ) {
    return
  }
  selectActiveTraceStep(index === liveStepIndex ? 'live' : index)
  const step = entries.value[index]
  if (step?.location?.file === selection.value.test.file.filepath) {
    openLocation(selection.value.test, step.location)
  }
}

function onStepKeydown(event: KeyboardEvent, index: number) {
  if (iframeRunning.value) {
    return
  }
  const firstIndex = hasLiveStep.value ? liveStepIndex : 0
  const lastIndex = entries.value.length - 1
  let nextIndex: number
  if (event.key === 'ArrowUp') {
    nextIndex = Math.max(index - 1, firstIndex)
  } else if (event.key === 'ArrowDown') {
    nextIndex = Math.min(index + 1, lastIndex)
  } else if (event.key === 'Home') {
    nextIndex = firstIndex
  } else if (event.key === 'End') {
    nextIndex = lastIndex
  } else {
    return
  }

  event.preventDefault()
  if (nextIndex === index) {
    return
  }
  onSelectStep(nextIndex)
  const nextButton = steps.value?.children[nextIndex - firstIndex]
  if (nextButton instanceof HTMLButtonElement) {
    nextButton.focus()
  }
}

let snapshotTargets: Element[] = []

watch(
  [displayedSnapshot, iframeEl],
  async ([snapshot, iframe], _, onCleanup) => {
    snapshotTargets = []
    if (!snapshot || !iframe) {
      return
    }
    // rrweb rebuilds the snapshot into the iframe document but leaves that
    // document still loading. While the page is also loading, this blocks the
    // page load event and the browser tab spins forever. Finishing the iframe
    // document with `document.close()` would switch it to quirks mode, so wait
    // for the page load before rebuilding instead.
    // TODO: fix upstream so the rebuilt document can be closed in standards mode.
    if (document.readyState !== 'complete') {
      let cancelled = false
      onCleanup(() => {
        cancelled = true
      })
      await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }))
      if (cancelled) {
        return
      }
    }
    const { serialized, selectorIds, viewport, scroll, pseudoClassIds } = snapshot
    iframe.style.width = `${viewport.width}px`
    iframe.style.height = `${viewport.height}px`
    // Rebuild snapshot into iframe contentDocument — pattern from rrweb replayer:
    // https://github.com/rrweb-io/rrweb/blob/master/packages/rrweb/src/replay/index.ts
    // Unlike Playwright which serves snapshots via HTTP, this is fully client-side
    // but external resources (images, stylesheets) won't load without a server.
    const doc = iframe.contentDocument!
    const mirror = createMirror()
    // rrweb >=2.0 hardened the API to force sandbox iframe usage https://github.com/rrweb-io/rrweb/issues/1817. We already ensure the same manually so opt-out the guard by UNSAFE_allowUnprotectedRebuild
    rebuild(serialized, {
      doc,
      cache: createCache(),
      mirror,
      UNSAFE_allowUnprotectedRebuild: true,
    })
    for (const [className, ids] of Object.entries(pseudoClassIds)) {
      for (const id of ids) {
        const el = mirror.getNode(id) as HTMLElement | null
        if (className === ':popover-open') {
          el?.showPopover?.()
        } else if (el?.classList) {
          el.classList.add(className)
        }
      }
    }
    iframe.contentWindow!.scrollTo(scroll?.x ?? 0, scroll?.y ?? 0)
    const elements = (selectorIds ?? [])
      .map((id) => mirror.getNode(id) as Element | null)
      .filter((el) => el != null)
    snapshotTargets = elements
    if (elements.length > 0) {
      // Overlay highlight technique adapted from Playwright's highlight.ts:
      // https://github.com/microsoft/playwright/blob/main/packages/injected/src/highlight.ts
      // getBoundingClientRect() gives viewport-relative coords; position:fixed overlay matches.
      // Simplified version: no shadow DOM glass pane, no tooltip.
      iframe.contentWindow!.requestAnimationFrame(() => {
        for (const el of elements) {
          const rect = el.getBoundingClientRect()
          const overlay = doc.createElement('div')
          overlay.setAttribute('data-testid', 'trace-view-highlight')
          overlay.style.cssText = `
          position: fixed;
          pointer-events: none;
          z-index: 2147483647;
          left: ${rect.left}px;
          top: ${rect.top}px;
          width: ${rect.width}px;
          height: ${rect.height}px;
          background: rgb(16 185 129 / 15%);
          border: 2px solid #059669;
          box-sizing: border-box;
        `
          overlay.style.display = showTraceSelectorHighlight.value ? '' : 'none'
          doc.documentElement.appendChild(overlay)
        }
      })
    }
  },
  { immediate: true },
)

watch(showTraceSelectorHighlight, (show) => {
  const overlays = iframeEl.value?.contentDocument?.querySelectorAll<HTMLElement>(
    '[data-testid="trace-view-highlight"]',
  )
  for (const overlay of overlays ?? []) {
    overlay.style.display = show ? '' : 'none'
  }
})

function getViewport() {
  return viewport.value
}

function getTargetPoint() {
  const element = snapshotTargets[0]
  if (!element || showAriaSnapshot.value) {
    return
  }
  const rect = element.getBoundingClientRect()
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

function getStepIcon(step: NormalizedBrowserTraceEntry) {
  if (isTraceStepInProgress(step)) {
    return 'i-carbon:circle-dash animate-spin'
  }
  if (step.status === 'fail') {
    return 'i-carbon:close-outline'
  }
  if (step.kind === 'expect') {
    return 'i-carbon:checkmark-outline'
  }
  if (step.kind === 'mark') {
    return 'i-carbon:bookmark'
  }
  if (step.kind === 'lifecycle') {
    return 'i-carbon:flag'
  }
  const name = formatStepName(step)
  if (name === 'fill' || name === 'type' || name === 'press') {
    return 'i-carbon:keyboard'
  }
  return name === 'hover' ? 'i-carbon:cursor-1' : 'i-carbon:touch-1'
}

function formatTraceTime(ms: number) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

function formatTraceTiming(step: NormalizedBrowserTraceEntry) {
  if (isTraceStepInProgress(step)) {
    return 'running'
  }

  const startTime = `+${formatTraceTime(step.startTime)}`
  return step.duration == null ? startTime : `${startTime} · ${formatTraceTime(step.duration)}`
}

function formatStepName(step: NormalizedBrowserTraceEntry) {
  if (step.name === 'vitest:onAfterRetryTask') {
    return 'test finished'
  }
  if (step.name.startsWith('vitest:')) {
    return step.name.slice('vitest:'.length)
  }
  return step.name
}

function isTraceStepInProgress(step: NormalizedBrowserTraceEntry) {
  return step.range?.phase === 'start'
}

function onSplitpanesResized({ panes }: SplitpanesResizedPayload) {
  if (panes.length === 2) {
    traceViewSplitSizes.value = [panes[0].size, panes[1].size]
  }
}
</script>

<template>
  <Splitpanes class="h-full min-h-0" :horizontal="stacked" @resized="onSplitpanesResized">
    <Pane :size="traceViewSplitSizes[0]" min-size="20" class="steps-pane flex flex-col">
      <TracePlaybackControls
        class="px-3 pt-2 pb-1"
        :playing="playing"
        :disabled="iframeRunning || entries.length < 2"
        @toggle="togglePlayback()"
      />
      <div
        ref="steps"
        class="steps flex-1 min-h-0 grid grid-cols-1 content-start scrolls"
        role="listbox"
        aria-label="Trace steps"
        :title="iframeRunning ? 'Inspect recorded steps after the run finishes' : undefined"
      >
        <button
          v-if="hasLiveStep"
          ref="liveStep"
          type="button"
          role="option"
          data-testid="trace-step"
          class="step live-step sticky z-2 flex items-center gap-2 text-left px-2 py-1.5 rounded text-13px font-medium"
          :aria-selected="showingLiveBrowser"
          :tabindex="showingLiveBrowser ? 0 : -1"
          @click="onSelectStep(liveStepIndex)"
          @keydown="onStepKeydown($event, liveStepIndex)"
        >
          <span class="i-carbon:application-web text-base text-$accent" aria-hidden="true" />
          <span data-testid="trace-step-name">Live Preview</span>
          <span v-if="iframeRunning" class="ml-auto text-muted text-11px font-mono">running</span>
        </button>
        <button
          v-for="(step, index) of entries"
          :key="index"
          type="button"
          role="option"
          data-testid="trace-step"
          :data-test-range="step.range?.phase"
          :disabled="iframeRunning"
          class="step relative text-left px-2 py-1.5 rounded text-13px enabled:hover:bg-active disabled:cursor-not-allowed"
          :class="{ 'text-warn': isTraceStepInProgress(step), 'text-fail': step.status === 'fail' }"
          :style="{ paddingInlineStart: `${0.5 + step.depth}rem` }"
          :aria-selected="selection?.selectedStepIndex === index"
          :tabindex="selection?.selectedStepIndex === index ? 0 : -1"
          @click="onSelectStep(index)"
          @keydown="onStepKeydown($event, index)"
        >
          <span
            v-if="step.depth > 0"
            class="absolute inset-y-0 border-l border-base"
            :style="{ insetInlineStart: `${step.depth}rem` }"
          />
          <div class="flex items-start gap-2">
            <span
              :class="[getStepIcon(step), getTraceEntryClass(step)]"
              class="mt-0.5 text-base shrink-0"
              aria-hidden="true"
            />
            <div class="min-w-0 flex-1">
              <div class="step-heading flex items-baseline gap-x-2">
                <div
                  class="step-name min-w-0 font-medium"
                  data-testid="trace-step-name"
                  :title="formatStepName(step)"
                >
                  {{ formatStepName(step) }}
                </div>
                <div class="step-time ml-auto font-mono text-11px text-muted whitespace-nowrap">
                  {{ formatTraceTiming(step) }}
                </div>
              </div>
              <div
                v-if="step.element"
                class="step-locator font-mono text-11px text-muted mt-0.5"
                :title="step.element.locator"
              >
                {{ step.element.locator }}
              </div>
            </div>
          </div>
        </button>
      </div>
    </Pane>
    <Pane :size="traceViewSplitSizes[1]" min-size="20">
      <!-- The orchestrator owns the tester iframe. Moving it would reload the test page. -->
      <slot />
      <template v-if="!showingLiveBrowser">
        <div
          v-if="showAriaSnapshot && displayedSnapshot?.ariaSnapshot != null"
          class="h-full flex flex-col"
        >
          <div class="flex items-center gap-2 px-3 py-1.5 border-b border-base text-13px">
            <span class="i-carbon:accessibility text-base text-$accent" />
            Accessibility tree
            <CopyButton
              class="ml-auto"
              :text="displayedSnapshot.ariaSnapshot"
              label="Copy ARIA snapshot"
            />
          </div>
          <pre
            data-testid="trace-aria-snapshot"
            class="scrolls p-3 font-mono text-xs leading-relaxed whitespace-pre"
            >{{ displayedSnapshot.ariaSnapshot }}</pre>
        </div>
        <div v-else class="preview-canvas h-full">
          <div
            :ref="setFitContainer"
            role="region"
            aria-label="Trace preview"
            class="h-full flex flex-col scrolls"
          >
            <div
              v-if="!displayedSnapshot || showAriaSnapshot"
              class="m-auto flex flex-col items-center text-center gap-2 text-13px text-muted"
            >
              <span class="i-carbon:screen-off text-2xl" />
              <span v-if="!selectedStep">No trace step found</span>
              <span v-else-if="!displayedSnapshot">No snapshot captured for this trace step</span>
              <span v-else>No aria snapshot for this step</span>
            </div>
            <div
              v-else
              class="preview-frame relative m-auto flex-none overflow-hidden"
              :style="scaledViewportStyle"
            >
              <iframe
                ref="iframeEl"
                title="Recorded viewport"
                :key="iframeSandbox"
                :sandbox="iframeSandbox"
                style="background: white; border: none; color-scheme: normal; transform-origin: 0 0"
                :style="{ transform: `scale(${zoomLevel})` }"
              />
              <TracePlaybackCursor :cursor="cursor" :zoom="zoomLevel" />
            </div>
          </div>
        </div>
      </template>
    </Pane>
  </Splitpanes>
</template>

<style scoped>
/*
 * Splitpanes' 20% minimum can leave only Live Preview visible, try fitting one
 * recorded step below it
 */
.steps-pane:has(.live-step) {
  min-block-size: min(9rem, 50%);
}

.steps {
  --padding: 0.25rem;
  --gap: 0.125rem;

  gap: var(--gap);
  padding-bottom: var(--padding);
  background: var(--background-color);
  container-type: inline-size;

  & > .step {
    margin-inline: var(--padding);

    &:first-child {
      margin-top: var(--padding);
    }

    &.live-step {
      grid-area: 1 / 1;
      top: var(--padding);
      margin-bottom: var(--gap);

      &[aria-selected='false']:hover {
        background-color: var(--panel);
      }

      & ~ .step {
        scroll-margin-block: calc(var(--live-step-height) + 1.25rem) 0.25rem;
      }
    }
  }

  &:has(.live-step) {
    container-type: inline-size scroll-state;

    &::before,
    &::after {
      content: '';
      z-index: 1;
      grid-area: 1 / 1;
      position: sticky;
      top: 0;
    }

    &::after {
      --fade: 1rem;

      pointer-events: none;
      box-sizing: border-box;
      height: calc(100% + var(--fade));
      padding-bottom: var(--fade);
      background:
        linear-gradient(var(--background-color) 0 0) content-box,
        linear-gradient(
            var(--background-color) 25%,
            color-mix(in srgb, var(--background-color) 95.7%, transparent) 34.375%,
            color-mix(in srgb, var(--background-color) 84.4%, transparent) 43.75%,
            color-mix(in srgb, var(--background-color) 68.4%, transparent) 53.125%,
            color-mix(in srgb, var(--background-color) 50%, transparent) 62.5%,
            color-mix(in srgb, var(--background-color) 31.6%, transparent) 71.875%,
            color-mix(in srgb, var(--background-color) 15.6%, transparent) 81.25%,
            color-mix(in srgb, var(--background-color) 4.3%, transparent) 90.625%,
            transparent 100%
          )
          left var(--fade-position, bottom var(--fade)) / 100% var(--fade) no-repeat;

      @media (prefers-reduced-motion: no-preference) {
        transition: background-position 150ms cubic-bezier(0.65, 0.05, 0.36, 1);
      }
    }

    &[data-scrolled]::after {
      --fade-position: bottom;
    }

    @container scroll-state(scrollable: top) {
      &::after {
        --fade-position: bottom;
      }
    }
  }
}

.step[aria-selected='true'] {
  background-color: color-mix(in srgb, currentColor 10%, var(--background-color));
}

.step[aria-selected='true']:not(.text-warn, .text-fail) {
  color: var(--accent);
}

.step[aria-selected='false'] :is(.step-name, .step-locator) {
  @apply truncate;
}

.step[aria-selected='true'] :is(.step-name, .step-locator) {
  overflow-wrap: anywhere;
}

.step[aria-selected='true'] .step-locator {
  color: var(--color-text);
}

@container (max-width: 220px) {
  .step-heading {
    display: block;
  }

  .step-time {
    white-space: normal;
  }
}
</style>
