<script setup lang="ts">
import type { RunMode, TaskState } from 'vitest'

defineProps<{
  state?: TaskState
  mode?: RunMode
  failedSnapshot?: boolean
  compact?: boolean
}>()
</script>

<template>
  <div
    v-if="state === 'pass'"
    data-testid="status-icon-pass"
    class="text-pass shrink-0"
    :class="compact ? 'i-carbon:checkmark' : 'i-carbon:checkmark-outline'"
  />
  <div
    v-else-if="failedSnapshot"
    v-tooltip.right="'Contains failed snapshot'"
    data-testid="status-icon-failed-snapshot"
    class="text-fail shrink-0 i-carbon:compare"
  />
  <div
    v-else-if="state === 'fail'"
    data-testid="status-icon-fail"
    class="text-fail shrink-0"
    :class="compact ? 'i-carbon:close' : 'i-carbon:close-outline'"
  />
  <div
    v-else-if="mode === 'todo' || state === 'todo'"
    v-tooltip.right="'Todo'"
    data-testid="status-icon-todo"
    class="text-muted shrink-0 i-carbon:document-blank"
  />
  <div
    v-else-if="mode === 'skip' || state === 'skip'"
    v-tooltip.right="'Skipped'"
    data-testid="status-icon-skip"
    class="text-skip shrink-0 i-carbon:skip-forward"
  />
  <div
    v-else
    data-testid="status-icon-running"
    class="text-warn shrink-0 i-carbon:circle-dash animate-spin"
  />
</template>
