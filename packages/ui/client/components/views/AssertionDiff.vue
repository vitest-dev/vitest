<script setup lang="ts">
import { computed, reactive } from 'vue'
import { config } from '~/composables/client'
import { isDark } from '~/composables/dark'
import { createAnsiToHtmlFilter, preferredDiffMode } from '~/composables/error'
import { compareValues, foldContext } from '~/utils/diff'
import { escapeHtml } from '~/utils/escape'
import CopyButton from '../CopyButton.vue'
import IconButton from '../IconButton.vue'

const props = defineProps<{
  diff: string
  expected?: string
  actual?: string
}>()

const modes = [
  { id: 'unified', title: 'Unified diff', icon: 'i-carbon:row' },
  { id: 'split', title: 'Side-by-side diff', icon: 'i-carbon:column' },
  { id: 'original', title: 'Original diff', icon: 'i-carbon:terminal' },
] as const
const mode = computed(
  () => modes.find((item) => item.id === preferredDiffMode.value)?.id ?? 'unified',
)
const options = computed(() =>
  typeof config.value.diff === 'object' ? config.value.diff : undefined,
)
const expanded = reactive(new Set<number>())

const comparison = computed(() => {
  if (typeof props.expected !== 'string' || typeof props.actual !== 'string') {
    return undefined
  }
  return compareValues(props.expected, props.actual)
})
const rows = computed(() => {
  if (!comparison.value || mode.value === 'original') {
    return undefined
  }
  const lines = comparison.value[mode.value]
  const context = options.value?.contextLines ?? 5
  return options.value?.expand
    ? lines
    : foldContext(lines, Number.isSafeInteger(context) && context >= 0 ? context : 5, expanded)
})
const original = computed(() => {
  const text = escapeHtml(props.diff)
  if (text.includes('\x1B')) {
    return createAnsiToHtmlFilter(isDark.value).toHtml(text)
  }
  return text
    .replace(/^(?:-|Expected:).*$/gm, '<span class="text-pass">$&</span>')
    .replace(/^(?:\+|Received:).*$/gm, '<span class="text-fail">$&</span>')
})
</script>

<template>
  <div
    data-testid="diff"
    class="diff mt-2 rounded-md border border-base bg-base overflow-hidden text-$color-text"
  >
    <header
      v-if="comparison"
      class="flex items-center gap-x-2 flex-wrap bg-header border-b border-base px-2 py-1 text-xs"
      :class="{ split: mode === 'split' }"
    >
      <span class="flex items-center gap-1 text-pass whitespace-nowrap">
        - Expected
        <CopyButton v-if="expected != null" :text="expected" label="Copy expected value" />
      </span>
      <span class="flex items-center gap-1 text-fail whitespace-nowrap">
        + Received
        <CopyButton v-if="actual != null" :text="actual" label="Copy received value" />
      </span>
      <div role="group" aria-label="Diff layout" class="flex gap-0.5 ml-auto text-base">
        <IconButton
          v-for="item in modes"
          :key="item.id"
          v-tooltip.bottom="item.title"
          :title="item.title"
          :icon="item.icon"
          :active="mode === item.id"
          :aria-pressed="mode === item.id"
          @click="preferredDiffMode = item.id"
        />
      </div>
    </header>
    <div v-if="rows" class="scrolls max-h-112 font-mono text-xs leading-5">
      <template v-for="(row, i) in rows" :key="i">
        <button
          v-if="!Array.isArray(row)"
          type="button"
          class="flex items-center gap-2 w-full px-3 py-1 text-muted font-sans bg-active hover:text-$accent"
          @click="expanded.add(row.start)"
        >
          <span class="i-carbon:arrows-vertical" />
          Show {{ row.count }} unchanged {{ row.count === 1 ? 'line' : 'lines' }}
        </button>
        <div v-else class="flex">
          <div v-for="(line, side) in row" :key="side" class="line" :class="line?.kind">
            <template v-if="line">
              <span
                v-if="mode === 'unified' || side === 0"
                class="gutter"
                :data-line="line.before"
                aria-hidden="true"
              />
              <span
                v-if="mode === 'unified' || side === 1"
                class="gutter"
                :data-line="line.after"
                aria-hidden="true"
              />
              <span class="marker">{{
                line.kind === 'expected' ? '- ' : line.kind === 'received' ? '+ ' : ''
              }}</span>
              <code v-if="line.parts"
                ><span
                  v-for="(part, j) in line.parts"
                  :key="j"
                  :class="{ changed: part.changed }"
                  >{{ part.text }}</span
                ></code
              >
              <code v-else>{{ line.text }}</code>
            </template>
          </div>
        </div>
      </template>
    </div>
    <div
      v-else
      class="scrolls max-h-112 p-2 whitespace-pre font-mono text-xs leading-5"
      v-html="original"
    />
  </div>
</template>

<style scoped>
.split > span:first-child {
  flex-basis: 50%;
}

.line {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 20px;
}

.line + .line {
  border-inline-start: 1px solid var(--divider);
}

.expected {
  --change: var(--pass);
}

.received {
  --change: var(--fail);
}

.expected,
.received {
  background: color-mix(in srgb, var(--change) 10%, transparent);
}

.gutter,
.marker {
  flex: none;
  user-select: none;
  color: var(--change, var(--muted));
}

.gutter {
  width: 5ch;
  padding-right: 0.75ch;
  text-align: right;
  border-inline-end: 1px solid var(--divider);
  background: color-mix(in srgb, var(--change, var(--muted)) 6%, transparent);
}

.gutter::before {
  content: attr(data-line);
}

.marker {
  width: 3ch;
  text-align: center;
}

code {
  white-space: break-spaces;
  overflow-wrap: anywhere;
  padding-right: 1ch;
}

code:empty::after {
  content: '↵';
  color: var(--change, var(--muted));
}

.changed {
  background: color-mix(in srgb, var(--change) 24%, transparent);
  border-radius: 2px;
}
</style>
