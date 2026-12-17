<script setup lang="ts">
import type { ParsedStack, TestError } from 'vitest'
import { computed } from 'vue'
import { showLocationSource } from '~/composables/codemirror'
import { isDark } from '~/composables/dark'
import { createAnsiToHtmlFilter, isTestFile, openInEditor } from '~/composables/error'
import { escapeHtml } from '~/utils/escape'

const props = defineProps<{
  fileId: string
  root: string
  filename?: string
  error: TestError
}>()

function relative(p: string) {
  if (p.startsWith(props.root)) {
    return p.slice(props.root.length)
  }
  return p
}

const filter = computed(() => createAnsiToHtmlFilter(isDark.value))

const isDiffShowable = computed(() => {
  return !!props.error?.diff
})

const diff = computed(() =>
  props.error.diff ? filter.value.toHtml(escapeHtml(props.error.diff)) : undefined,
)

const message = computed(() => filter.value.toHtml(escapeHtml(props.error.message || '')))

function showCode(stack: ParsedStack) {
  if (isTestFile(stack.file, props.filename)) {
    return showLocationSource(props.fileId, stack)
  }
  return openInEditor(stack.file, stack.line, stack.column)
}
</script>

<template>
  <div class="scrolls mt-1 leading-relaxed">
    <pre
      class="text-$color-text"
    ><b class="text-fail">{{ error.name }}</b>: <span v-html="message" /></pre>
    <div
      v-for="(stack, i) of error.stacks"
      :key="i"
      class="text-muted text-xs flex gap-x-2 items-center"
      data-testid="stack"
    >
      <pre> - {{ relative(stack.file) }}:{{ stack.line }}:{{ stack.column }}</pre>
      <div
        v-tooltip.bottom="'Open in Editor'"
        class="i-carbon-launch hover:text-$accent hover:cursor-pointer min-w-1em min-h-1em"
        tabindex="0"
        aria-label="Open in Editor"
        @click.passive="showCode(stack)"
      />
    </div>
    <template v-if="isDiffShowable">
      <pre
        class="mt-2 p-2 bg-base text-$color-text rounded w-max min-w-full"
        data-testid="diff"
        v-html="diff"
      />
    </template>
  </div>
</template>
