<script setup lang="ts">
import { Dropdown } from 'floating-vue'
import IconButton from '~/components/IconButton.vue'
import { useTraceZoom } from '~/composables/trace-view'

defineProps<{
  disabled?: boolean
}>()

const { level, percent, nextIn, nextOut, zoomIn, zoomOut, resetZoom, fit } = useTraceZoom()
</script>

<template>
  <Dropdown placement="bottom-end" :disabled="disabled">
    <button
      type="button"
      aria-label="Trace zoom"
      data-testid="trace-zoom-trigger"
      :disabled="disabled"
      class="preview-control font-mono"
    >
      <span>{{ percent }}</span>
      <span class="i-carbon:chevron-down text-muted" />
    </button>
    <template #popper>
      <div data-testid="trace-zoom-popover" class="flex items-center gap-1 py-1 text-base">
        <IconButton
          title="Zoom Out"
          icon="i-carbon:subtract"
          :disabled="nextOut == null"
          @click="zoomOut()"
        />
        <span data-testid="trace-zoom-percent" class="w-10 text-center text-xs font-mono">{{
          percent
        }}</span>
        <IconButton
          title="Zoom In"
          icon="i-carbon:add"
          :disabled="nextIn == null"
          @click="zoomIn()"
        />
        <button type="button" class="preview-control ml-1" @click="fit()">
          <span class="i-carbon:zoom-fit text-base" /> Fit
        </button>
        <button type="button" class="preview-control" :disabled="level === 1" @click="resetZoom()">
          Reset
        </button>
      </div>
    </template>
  </Dropdown>
</template>
