<script setup lang="ts">
import type { RunnerTask } from 'vitest'
import { computed } from 'vue'
import StatusIcon from '../StatusIcon.vue'

const { task } = defineProps<{ task: RunnerTask }>()
const status = computed(() => {
  const state = task.result?.state
  if (state === 'pass') {
    const message =
      task.type === 'test'
        ? 'The test has passed without any errors'
        : `All tests passed in this ${'filepath' in task ? 'file' : 'suite'}`
    return { message, color: 'text-pass' }
  }
  if (state === 'fail') {
    return { message: 'Failed', color: 'text-fail' }
  }
  if (task.mode === 'todo' || state === 'todo') {
    return { message: 'Todo', color: 'text-muted' }
  }
  if (task.mode === 'skip' || state === 'skip') {
    return { message: 'Skipped', color: 'text-skip' }
  }
  return { message: state === 'run' ? 'Running' : 'Pending', color: 'text-warn' }
})
</script>

<template>
  <div class="result-block flex items-center gap-2" :class="status.color">
    <StatusIcon :mode="task.mode" :state="task.result?.state" class="text-base" />
    {{ status.message }}
  </div>
</template>
