<script setup lang="ts">
import { explorerTree } from '~/composables/explorer'
import { filter } from '~/composables/explorer/state'
import { explorerVisible } from '~/composables/navigation'
import DashboardEntry from './DashboardEntry.vue'

function toggleFilter(type: 'success' | 'failed' | 'skipped' | 'slow' | 'total') {
  explorerVisible.value = true
  // Reset all filters first
  filter.success = false
  filter.failed = false
  filter.skipped = false
  filter.slow = false

  if (type === 'total') {
    return
  }
  // Then set the selected one
  filter[type] = true
}
</script>

<template>
  <div class="flex flex-wrap gap-2" data-testid="tests-entry">
    <DashboardEntry
      class="text-pass"
      interactive
      icon="i-carbon:checkmark-outline"
      :aria-pressed="filter.success"
      data-testid="pass-entry"
      @click="toggleFilter('success')"
    >
      <template #header> Pass </template>
      <template #body>
        {{ explorerTree.summary.testsSuccess }}
      </template>
    </DashboardEntry>
    <DashboardEntry
      :class="explorerTree.summary.testsFailed ? 'text-fail' : 'text-muted'"
      interactive
      icon="i-carbon:close-outline"
      :aria-pressed="filter.failed"
      data-testid="fail-entry"
      @click="toggleFilter('failed')"
    >
      <template #header> Fail </template>
      <template #body>
        {{ explorerTree.summary.testsFailed }}
      </template>
    </DashboardEntry>
    <DashboardEntry
      v-if="explorerTree.summary.testsExpectedFail"
      class="text-cyan-700 dark:text-cyan-400"
      icon="i-carbon:checkmark-outline-error"
      data-testid="expected-fail-entry"
    >
      <template #header> Expected Fail </template>
      <template #body>
        {{ explorerTree.summary.testsExpectedFail }}
      </template>
    </DashboardEntry>
    <DashboardEntry
      v-if="explorerTree.summary.testsSkipped"
      class="text-skip"
      interactive
      icon="i-carbon:skip-forward"
      :aria-pressed="filter.skipped"
      data-testid="skipped-entry"
      @click="toggleFilter('skipped')"
    >
      <template #header> Skip </template>
      <template #body>
        {{ explorerTree.summary.testsSkipped }}
      </template>
    </DashboardEntry>
    <DashboardEntry
      v-if="explorerTree.summary.testsTodo"
      class="text-muted"
      icon="i-carbon:document-blank"
      data-testid="todo-entry"
    >
      <template #header> Todo </template>
      <template #body>
        {{ explorerTree.summary.testsTodo }}
      </template>
    </DashboardEntry>
    <DashboardEntry
      interactive
      icon="i-carbon:list-checked"
      data-testid="total-entry"
      @click="toggleFilter('total')"
    >
      <template #header> Total </template>
      <template #body>
        {{ explorerTree.summary.totalTests }}
      </template>
    </DashboardEntry>
    <DashboardEntry
      v-if="explorerTree.summary.testsSlow"
      class="text-warn"
      interactive
      icon="i-carbon:timer"
      :aria-pressed="filter.slow"
      data-testid="slow-entry"
      @click="toggleFilter('slow')"
    >
      <template #header> Slow </template>
      <template #body>
        {{ explorerTree.summary.testsSlow }}
      </template>
    </DashboardEntry>
  </div>
</template>
