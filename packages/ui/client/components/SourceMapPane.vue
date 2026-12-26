<script setup lang="ts">
import type { MappedFile, MappedSpan } from '~/utils/source-map'
import { useVirtualList } from '@vueuse/core'
import { computed, nextTick } from 'vue'
import CopyButton from './CopyButton.vue'

export interface ScrollAnchor {
  span?: MappedSpan
  offset: number
  progress: number
}

const props = defineProps<{
  file: MappedFile
  label: 'Source' | 'Transformed'
  active?: MappedSpan
  color: (index: number) => string
}>()

const emit = defineEmits<{
  preview: [index?: number]
  select: [index: number]
  scroll: [anchor?: ScrollAnchor]
}>()

const lineHeight = 26
const { list, containerProps, wrapperProps, scrollTo } = useVirtualList(
  computed(() => props.file.lines),
  { itemHeight: lineHeight },
)

const lines = computed(() =>
  list.value.map(({ data, index }) => {
    const parts: { text: string; mapping?: number }[] = []
    let start = 0
    for (const span of props.file.spans[index] ?? []) {
      if (span.start > start) {
        parts.push({ text: data.slice(start, span.start) })
      }
      parts.push({ text: data.slice(span.start, span.end), mapping: span.index })
      start = span.end
    }
    if (start < data.length) {
      parts.push({ text: data.slice(start) })
    }
    return { index, parts }
  }),
)

function activeElement() {
  return containerProps.ref.value?.querySelector<HTMLElement>('.segment[data-active="true"]')
}

// Remember programmatic scrolls so they don't move the other pane back.
let lastScrollTop = 0
function onScroll() {
  const container = containerProps.ref.value
  if (!container || container.scrollTop === lastScrollTop) {
    emit('scroll')
    return
  }
  const { scrollTop, clientHeight, scrollHeight } = container
  lastScrollTop = scrollTop
  const center = (scrollTop + (clientHeight - lineHeight) / 2) / lineHeight
  let span: MappedSpan | undefined
  for (const { index } of list.value) {
    const candidate = props.file.spans[index]?.[0]
    if (candidate && (!span || Math.abs(index - center) < Math.abs(span.line - center))) {
      span = candidate
    }
  }
  emit('scroll', {
    span,
    offset: scrollTop - (span?.line ?? 0) * lineHeight,
    progress: scrollTop / Math.max(1, scrollHeight - clientHeight),
  })
}

function align(line: number | undefined, { offset, progress }: ScrollAnchor) {
  const container = containerProps.ref.value
  if (!container) {
    return
  }
  container.scrollTop =
    line == null || progress <= 0 || progress >= 1
      ? progress * (container.scrollHeight - container.clientHeight)
      : line * lineHeight + offset
  lastScrollTop = container.scrollTop
}

async function reveal() {
  const container = containerProps.ref.value
  if (!container || !props.active) {
    return
  }
  const line = props.active.line
  const top = line * lineHeight - container.scrollTop
  if (top < 0 || top + lineHeight > container.clientHeight) {
    scrollTo(line, { block: 'center' })
    lastScrollTop = container.scrollTop
    await nextTick()
  }
  activeElement()?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  lastScrollTop = container.scrollTop
}

function bounds() {
  const element = activeElement()
  const container = containerProps.ref.value
  if (!element || !container) {
    return
  }
  const rect = element.getBoundingClientRect()
  const pane = container.getBoundingClientRect()
  const gutter = element.parentElement?.firstElementChild?.getBoundingClientRect()
  const left = Math.max(rect.left, gutter?.right ?? pane.left)
  const right = Math.min(rect.right, pane.right)
  if (right > left && rect.top >= pane.top && rect.bottom <= pane.bottom) {
    return { left, right, top: rect.top, bottom: rect.bottom }
  }
}

defineExpose({ reveal, bounds, align })
</script>

<template>
  <section class="flex flex-col flex-1 min-h-0 min-w-0" :aria-label="label">
    <header
      class="flex items-center gap-2 px-3 h-9 shrink-0 text-13px font-medium border-b border-base bg-header"
    >
      <span
        class="text-base shrink-0"
        :class="label === 'Source' ? 'i-carbon:document text-$accent' : 'i-carbon:code text-$blue'"
      />
      <h3>{{ label }}</h3>
      <slot />
      <span v-if="active" class="badge" :style="{ color: color(active.index) }">
        {{ active.line + 1 }}:{{ active.start + 1 }}
      </span>
      <CopyButton
        class="ml-auto"
        :text="file.text"
        :label="label === 'Source' ? 'Copy source' : 'Copy transformed code'"
      />
    </header>
    <div
      v-bind="containerProps"
      tabindex="0"
      :aria-label="`${label} code`"
      class="lines scrolls flex-1 min-h-0 text-13px font-mono text-muted"
      :style="{
        '--line-height': `${lineHeight}px`,
        '--gutter': `${String(file.lines.length).length + 3}ch`,
      }"
      @scroll="onScroll"
    >
      <div v-bind="wrapperProps">
        <div v-for="{ index, parts } of lines" :key="index" class="line">
          <span class="number" aria-hidden="true">{{ index + 1 }}</span>
          <template v-for="(part, i) of parts" :key="i">
            <span v-if="part.mapping == null">{{ part.text }}</span>
            <span
              v-else
              class="segment"
              :data-active="active?.index === part.mapping"
              :style="{ '--tone': color(part.mapping) }"
              @mouseenter="emit('preview', part.mapping)"
              @mouseleave="emit('preview')"
              @click="emit('select', part.mapping)"
              v-text="part.text"
            />
          </template>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.lines {
  padding-block: 6px;
  scroll-padding-inline: var(--gutter) 1ch;
  tab-size: 2;
}

.line {
  white-space: pre;
  line-height: var(--line-height);
  min-width: max-content;
  padding-right: 1ch;
}

.number {
  @apply inline-block sticky left-0 text-right pr-3 select-none bg-base;
  width: var(--gutter);
}

.line:has([data-active='true']) .number {
  color: var(--color-text);
  font-weight: 600;
}

.segment {
  cursor: pointer;
  color: var(--color-text);
  background: color-mix(in srgb, var(--tone) 15%, transparent);
  border-radius: 2px;
  padding-block: 1px;
}

.segment[data-active='true'] {
  background: color-mix(in srgb, var(--tone) 30%, var(--background-color));
  outline: 1.5px solid var(--tone);
}
</style>
