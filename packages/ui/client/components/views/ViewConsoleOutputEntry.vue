<script setup lang="ts">
import type { UserConsoleLog } from 'vitest'

defineProps<{
  taskName: string
  type: UserConsoleLog['type']
  time: UserConsoleLog['time']
  content: UserConsoleLog['content']
}>()

function formatTime(t: number) {
  return new Date(t).toLocaleTimeString()
}
</script>

<template>
  <div class="border-b border-base px-4 py-3">
    <div class="flex items-center gap-2 text-xs mb-1.5 text-muted">
      <div class="badge" :class="{ 'text-fail': type === 'stderr' }">{{ type }}</div>
      <div class="truncate" :title="taskName">{{ taskName }}</div>
      <time class="ml-auto whitespace-nowrap">{{ formatTime(time) }}</time>
    </div>
    <pre data-type="html" v-html="content" />
  </div>
</template>
