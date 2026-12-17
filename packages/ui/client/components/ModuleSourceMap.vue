<script setup lang="ts">
import type { ScrollAnchor } from './SourceMapPane.vue'
import type { ModuleSourceMap } from '~/utils/source-map'
import { useMediaQuery, useResizeObserver } from '@vueuse/core'
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useId,
  useTemplateRef,
  watch,
} from 'vue'
import { buildSourceMap } from '~/utils/source-map'
import CopyButton from './CopyButton.vue'
import IconButton from './IconButton.vue'
import SourceMapPane from './SourceMapPane.vue'

const { map, source, code } = defineProps<{
  map: ModuleSourceMap
  source: string
  code: string
}>()

const data = computed(() => buildSourceMap(map, source, code))
interface Selection {
  index: number
  reverse: boolean
}

const selected = ref<Selection>()
const hovered = ref<Selection>()
const current = computed(() => hovered.value ?? selected.value)
const index = computed(() => current.value?.index ?? -1)
const active = computed(() => data.value.mappings[index.value])
const selectedSource = ref(data.value.mappings[0]?.source ?? 0)
const sourceIndex = computed(() => active.value?.source ?? selectedSource.value)
const original = computed(() => data.value.originals[sourceIndex.value])
const snippets = computed(() => {
  const { original: from, generated: to } = active.value
  return {
    source: original.value.lines[from.line].slice(from.start, from.end),
    transformed: data.value.generated.lines[to.line].slice(to.start, to.end),
  }
})
const colors = ['--blue', '--accent', '--skip', '--warn', '--cyan', '--magenta']

function color(i: number) {
  return `var(${colors[data.value.mappings[i].original.index % colors.length]})`
}

const panes = useTemplateRef('panes')
const left = useTemplateRef('left')
const right = useTemplateRef('right')
const stacked = useMediaQuery('(max-width: 767px)')
const marker = useId()
const arrow = ref('')

function drawArrow() {
  const from = left.value?.bounds()
  const to = right.value?.bounds()
  const box = panes.value?.getBoundingClientRect()
  if (!from || !to || !box) {
    arrow.value = ''
    return
  }
  // Keep the curve between the panes so the arrow doesn't cross the code.
  const x1 = Math.min(from.right - box.left - 3, box.width - 24)
  const x2 = stacked.value
    ? Math.min(to.right - box.left - 3, box.width - 24)
    : to.left - box.left + 3
  const y1 = from.bottom - box.top + 4
  const y2 = (stacked.value ? to.top - 4 : to.bottom + 4) - box.top
  const middle = stacked.value ? box.width - 6 : box.width / 2
  const a = Math.max(x1, middle - 24)
  const b = stacked.value ? middle - 16 : Math.min(x2, middle + 16)
  arrow.value = current.value?.reverse
    ? `M${x2} ${y2} H${b} C${middle} ${y2} ${middle} ${y1} ${a} ${y1} H${x1}`
    : `M${x1} ${y1} H${a} C${middle} ${y1} ${middle} ${y2} ${b} ${y2} H${x2}`
}

let frame = 0
function scheduleArrow() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(drawArrow)
}

watch(current, scheduleArrow, { flush: 'post' })
useResizeObserver(panes, scheduleArrow)
onBeforeUnmount(() => cancelAnimationFrame(frame))

function syncScroll(anchor: ScrollAnchor | undefined, reverse: boolean) {
  if (anchor) {
    const mapping = anchor.span && data.value.mappings[anchor.span.index]
    const line =
      mapping?.source === sourceIndex.value
        ? (reverse ? mapping.original : mapping.generated).line
        : undefined
    const target = reverse ? left.value : right.value
    target?.align(line, anchor)
  }
  scheduleArrow()
}

async function preview(i: number | undefined, reverse: boolean) {
  hovered.value = i == null ? undefined : { index: i, reverse }
  if (i != null) {
    await nextTick()
    const target = reverse ? left.value : right.value
    await target?.reveal()
  }
}

async function reveal() {
  await nextTick()
  await Promise.all([left.value?.reveal(), right.value?.reveal()])
  scheduleArrow()
}

function select(i: number, reverse = false) {
  const mapping = data.value.mappings[i]
  if (mapping) {
    selectedSource.value = mapping.source
    selected.value = { index: i, reverse }
    hovered.value = undefined
    reveal()
  }
}

function toggle(i: number, reverse = false) {
  if (selected.value?.index === i) {
    selected.value = undefined
    hovered.value = undefined
  } else {
    select(i, reverse)
  }
}

function selectSource(event: Event) {
  if (event.target instanceof HTMLSelectElement) {
    const file = Number(event.target.value)
    select(data.value.mappings.findIndex((mapping) => mapping.source === file))
  }
}

onMounted(() => {
  if (data.value.mappings.length) {
    hovered.value = { index: 0, reverse: false }
    reveal()
  }
})
</script>

<template>
  <div
    v-if="data.mappings.length"
    class="flex flex-col flex-1 min-h-0"
    @keydown.left.prevent="select(index - 1)"
    @keydown.right.prevent="select(index + 1)"
  >
    <div ref="panes" class="relative flex flex-col md:flex-row flex-1 min-h-0">
      <SourceMapPane
        ref="left"
        label="Source"
        :file="original"
        :active="active?.original"
        :color="color"
        @preview="preview($event, false)"
        @select="toggle($event)"
        @scroll="syncScroll($event, false)"
      >
        <select
          v-if="map.sources.length > 1"
          aria-label="Original source"
          class="preview-control min-w-0 max-w-50% font-mono"
          :value="sourceIndex"
          @change="selectSource"
          @keydown.stop
        >
          <option
            v-for="(file, i) of map.sources"
            :key="i"
            :value="i"
            :disabled="!data.originals[i].spans.length"
          >
            {{ file }}
          </option>
        </select>
      </SourceMapPane>
      <SourceMapPane
        ref="right"
        label="Transformed"
        class="border-base border-t md:border-t-0 md:border-l"
        :file="data.generated"
        :active="active?.generated"
        :color="color"
        @preview="preview($event, true)"
        @select="toggle($event, true)"
        @scroll="syncScroll($event, true)"
      />
      <svg
        v-if="active && arrow"
        class="absolute inset-0 w-full h-full pointer-events-none"
        :style="{ color: color(index) }"
        aria-hidden="true"
      >
        <defs>
          <marker
            :id="marker"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
          </marker>
        </defs>
        <path :d="arrow" stroke="var(--background-color)" stroke-width="4" fill="none" />
        <path
          :d="arrow"
          stroke="currentColor"
          stroke-width="1.75"
          fill="none"
          :marker-end="`url(#${marker})`"
        />
      </svg>
    </div>
    <footer
      class="flex gap-2 items-center border-t border-base px-3 py-1.5 bg-header text-muted text-xs"
    >
      <IconButton
        v-tooltip.top="'Previous mapping (←)'"
        title="Previous mapping"
        icon="i-carbon:chevron-left"
        class="text-base"
        :disabled="index <= 0"
        @click="select(index - 1)"
      />
      <span class="font-mono whitespace-nowrap"
        >{{ active ? index + 1 : '–' }} / {{ data.mappings.length }}</span
      >
      <IconButton
        v-tooltip.top="'Next mapping (→)'"
        title="Next mapping"
        icon="i-carbon:chevron-right"
        class="text-base"
        :disabled="index === data.mappings.length - 1"
        @click="select(index + 1)"
      />
      <div
        v-if="active"
        class="flex items-center gap-2 min-w-0 font-mono text-$color-text border-l border-base pl-3"
        role="status"
        :title="active.name"
      >
        <span class="truncate" :title="snippets.source">{{ snippets.source }}</span>
        <template v-if="snippets.source !== snippets.transformed">
          <span
            class="i-carbon:arrow-right shrink-0 text-sm"
            :style="{ color: color(index) }"
            aria-hidden="true"
          />
          <span class="sr-only">becomes</span>
          <span class="truncate" :title="snippets.transformed">{{ snippets.transformed }}</span>
        </template>
      </div>
      <span class="hidden md:block ml-auto shrink-0">
        Hover to follow · {{ selected?.index === index ? 'Click to unpin' : 'Click to pin' }}
      </span>
      <CopyButton class="ml-auto md:ml-1" label="Copy source map mappings" :text="map.mappings" />
    </footer>
  </div>
  <div v-else class="grid-canvas flex-1 flex items-center justify-center text-muted text-sm gap-2">
    No matching source positions found.
    <CopyButton label="Copy source map mappings" :text="map.mappings" />
  </div>
</template>
