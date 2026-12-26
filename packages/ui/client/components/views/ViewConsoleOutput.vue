<script setup lang="ts">
import { computed } from 'vue'
import { client, currentLogs as logs } from '~/composables/client'
import { isDark } from '~/composables/dark'
import { createAnsiToHtmlFilter } from '~/composables/error'
import { escapeHtml } from '~/utils/escape'
import { getNames } from '../../../../vitest/src/utils/tasks.ts'
import ViewConsoleOutputEntry from './ViewConsoleOutputEntry.vue'

const formattedLogs = computed(() => {
  const data = logs.value
  if (data) {
    const filter = createAnsiToHtmlFilter(isDark.value)
    return data.map(({ taskId, type, time, content }) => ({
      taskId,
      type,
      time,
      content: filter.toHtml(escapeHtml(content)),
    }))
  }

  return undefined
})

function getTaskName(id?: string) {
  const task = id && client.state.idMap.get(id)
  if (task && 'filepath' in task) {
    return task.name
  }
  return (task ? getNames(task).slice(1).join(' > ') : '-') || '-'
}
</script>

<template>
  <div v-if="formattedLogs?.length" class="scrolls h-full text-13px" data-testid="logs">
    <div v-for="{ taskId, type, time, content } of formattedLogs" :key="taskId" class="font-mono">
      <ViewConsoleOutputEntry
        :task-name="getTaskName(taskId)"
        :type="type"
        :time="time"
        :content="content"
      />
    </div>
  </div>
  <div v-else class="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted">
    <span class="i-carbon:terminal text-3xl" />
    No console output
  </div>
</template>
