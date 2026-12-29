<script setup lang="ts">
import type { ImportDuration } from 'vitest'
import type { ModuleType } from '~/composables/module-graph'
import { isAbsolute, relative } from 'pathe'
import { computed } from 'vue'
import { config, isReport } from '~/composables/client'
import { getDurationClass } from '~/composables/module-graph'
import { formatPreciseTime, formatTime, getExternalModuleName } from '~/utils/task'
import IconButton from './IconButton.vue'

const { imports } = defineProps<{
  imports: (ImportDuration & { id: string })[]
}>()

const emit = defineEmits<{
  select: [moduleId: string, type: ModuleType]
  close: []
}>()

const rows = computed(() => {
  const slowest = imports[0]?.totalTime
  const root = config.value.root
  return imports.map((entry) => {
    const id = entry.external ? getExternalModuleName(entry.id) : entry.id
    const path = root && isAbsolute(id) ? relative(root, id) : id
    const start = path.lastIndexOf('/') + 1
    return {
      ...entry,
      directory: path.slice(0, start),
      filename: path.slice(start),
      percent: slowest ? Math.round((entry.totalTime / slowest) * 100) : 0,
    }
  })
})
</script>

<template>
  <section
    aria-label="Import Duration Breakdown"
    class="breakdown flex flex-col rounded-md border border-base bg-base shadow-md overflow-hidden"
  >
    <header class="panel-header">
      <span class="timer i-carbon:timer text-base text-$accent shrink-0" />
      <h2 class="truncate">Import Duration Breakdown</h2>
      <span class="badge text-muted">{{ rows.length }}</span>
      <IconButton
        v-tooltip.bottom="'Close (Esc)'"
        title="Close import breakdown"
        icon="i-carbon:close"
        class="ml-auto text-base"
        @click="emit('close')"
      />
    </header>
    <div v-if="rows.length" class="scrolls min-h-0">
      <table class="w-full table-fixed text-right text-xs">
        <thead class="sticky top-0 bg-header text-muted">
          <tr>
            <th scope="col" class="text-left">Module</th>
            <th scope="col" class="time" v-tooltip.bottom="'Import time excluding static imports'">
              Self
            </th>
            <th
              scope="col"
              class="time"
              aria-sort="descending"
              v-tooltip.bottom="'Import time including static imports'"
            >
              <span class="inline-flex items-center gap-1">
                Total
                <span class="i-carbon:arrow-down" aria-hidden="true" />
              </span>
            </th>
            <th
              scope="col"
              class="comparison"
              v-tooltip.bottom="'Total time relative to the slowest import'"
            >
              Relative
            </th>
          </tr>
        </thead>
        <tbody class="font-mono">
          <tr v-for="row of rows" :key="row.id" class="border-t border-base hover:bg-active">
            <td :class="{ 'cursor-pointer': !isReport }">
              <button
                type="button"
                class="module flex items-center w-full text-left enabled:hover:underline"
                :disabled="isReport"
                :title="row.id"
                @click="emit('select', row.id, row.external ? 'external' : 'inline')"
              >
                <span
                  class="shrink-0 text-sm mr-1.5"
                  :class="
                    row.external ? 'i-carbon:package text-warn' : 'i-carbon:document text-$accent'
                  "
                  aria-hidden="true"
                />
                <span class="truncate" dir="rtl">
                  <bdi dir="ltr"
                    ><span class="text-muted">{{ row.directory }}</span>{{ row.filename }}</bdi
                  >
                </span>
              </button>
            </td>
            <td
              :class="getDurationClass(row.selfTime) || 'text-muted'"
              :title="formatPreciseTime(row.selfTime)"
            >
              {{ formatTime(row.selfTime) }}
            </td>
            <td :class="getDurationClass(row.totalTime)" :title="formatPreciseTime(row.totalTime)">
              {{ formatTime(row.totalTime) }}
            </td>
            <td>
              <div class="flex items-center gap-2">
                <div
                  class="bar flex-1 h-1.5 rounded-sm overflow-hidden bg-active"
                  aria-hidden="true"
                >
                  <div
                    class="h-full rounded-sm bg-current"
                    :class="getDurationClass(row.totalTime) || 'text-$accent'"
                    :style="{ width: `${row.percent}%` }"
                  />
                </div>
                <span class="ml-auto w-4ch text-muted">{{ row.percent }}%</span>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="p-4 text-center text-13px text-muted">
      No import timings recorded for this file.
    </p>
  </section>
</template>

<style scoped>
.breakdown {
  container-type: inline-size;
  width: min(34rem, 100% - 1rem);
  max-height: min(30rem, 100% - 1rem);
}

th {
  @apply font-medium;
}

th,
td:not(:first-child),
.module {
  @apply px-3 py-2;
}

.time {
  width: 4.75rem;
}

.comparison {
  width: 8rem;
}

@container (max-width: 440px) {
  th,
  td:not(:first-child),
  .module {
    @apply px-1.5;
  }

  .time,
  .comparison {
    width: 4rem;
  }

  .bar {
    display: none;
  }
}

@container (max-width: 310px) {
  .timer,
  .module > :first-child {
    display: none;
  }
}
</style>
