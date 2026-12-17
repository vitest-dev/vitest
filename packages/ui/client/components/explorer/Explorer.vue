<script setup lang="ts">
import type { RunnerTestFile as File, RunnerTask as Task } from 'vitest'
import { hideAllPoppers } from 'floating-vue'
import { computed, ref } from 'vue'
import { RecycleScroller } from 'vue-virtual-scroller'
import { availableProjects, config, isReport } from '~/composables/client'
import { useSearch } from '~/composables/explorer/search'
import { ALL_PROJECTS, projectSort } from '~/composables/explorer/state'
import { activeFileId, selectedTest } from '~/composables/params'
import { disableVirtualization } from '~/constants'
import FilterStatus from '../FilterStatus.vue'
import IconButton from '../IconButton.vue'
import ExplorerItem from './ExplorerItem.vue'
import 'vue-virtual-scroller/dist/vue-virtual-scroller.css'

defineOptions({ inheritAttrs: false })

const { onItemClick } = defineProps<{
  onItemClick?: (task: Task) => void
}>()

const emit = defineEmits<{
  (event: 'item-click', files?: File[]): void
  (event: 'run', files?: File[]): void
}>()

const includeTaskLocation = computed(() => config.value.includeTaskLocation)
const slowTime = computed(() => {
  const threshold = config.value.slowTestThreshold
  if (typeof threshold === 'number') {
    return ` (>${threshold}ms)`
  }

  return ''
})

const searchBox = ref<HTMLInputElement | undefined>()
const selectProjectRef = ref<HTMLSelectElement | undefined>()
const sortProjectRef = ref<HTMLSelectElement | undefined>()

const {
  initialized,
  filter,
  search,
  disableFilter,
  isFiltered,
  isFilteredByStatus,
  disableClearSearch,
  clearAll,
  clearSearch,
  clearFilter,
  filteredFiles,
  testsTotal,
  uiEntries,
  enableProjects,
  disableClearProjects,
  currentProject,
  currentProjectName,
  clearProject,
  clearProjectSort,
  disableClearProjectSort,
  searchMatcher,
} = useSearch(searchBox, selectProjectRef, sortProjectRef)
</script>

<template>
  <div class="h-full flex flex-col">
    <div class="panel-header">
      <slot
        name="header"
        :filtered-files="isFiltered || isFilteredByStatus ? filteredFiles : undefined"
      />
    </div>
    <div class="controls scrolls flex flex-col gap-2 p-3 border-base border-b">
      <div class="field">
        <div class="i-carbon:search text-muted shrink-0" />
        <input
          ref="searchBox"
          v-model="search"
          aria-label="Search tests"
          placeholder="Search... by name or tag:expression"
          class="outline-none bg-transparent min-w-0 flex-1 placeholder:text-muted"
          @keydown.esc="clearSearch(false)"
          @keydown.enter="emit('run', isFiltered || isFilteredByStatus ? filteredFiles : undefined)"
        />
        <IconButton
          v-if="!disableClearSearch"
          v-tooltip.bottom="'Clear search'"
          title="Clear search"
          icon="i-carbon:close"
          @click.passive="clearSearch(true)"
        />
      </div>
      <div class="flex gap-2 flex-wrap">
        <div v-if="enableProjects" class="flex items-center gap-1 flex-1 basis-32 min-w-0">
          <div class="field flex-1 relative min-w-0">
            <div class="i-carbon:workspace text-muted pointer-events-none absolute" />
            <select
              id="project-select"
              ref="selectProjectRef"
              v-model="currentProject"
              aria-label="Projects"
              :class="{ 'text-$accent': !disableClearProjects }"
            >
              <option :value="ALL_PROJECTS">All Projects</option>
              <option v-for="project in availableProjects" :key="project" :value="project">
                {{ project }}
              </option>
            </select>
            <div
              class="i-carbon:chevron-down absolute right-2 top-1/2 op50 -translate-y-1/2 pointer-events-none"
            />
          </div>

          <IconButton
            v-tooltip.bottom="'Clear project filter'"
            v-if="!disableClearProjects"
            title="Clear project filter"
            icon="i-carbon:close"
            @click.passive="clearProject(true)"
          />
        </div>
        <div class="flex items-center gap-1 flex-1 basis-32 min-w-0">
          <div class="field flex-1 relative min-w-0">
            <div class="i-carbon:arrows-vertical text-muted pointer-events-none absolute" />
            <select
              id="project-sort"
              ref="sortProjectRef"
              v-model="projectSort"
              aria-label="Sort by"
              :class="{ 'text-$accent': !disableClearProjectSort }"
            >
              <option value="default">Default order</option>
              <option value="duration-desc">Slowest first</option>
              <option value="duration-asc">Fastest first</option>
              <option v-if="enableProjects" value="asc">Project A-Z</option>
              <option v-if="enableProjects" value="desc">Project Z-A</option>
            </select>
            <div
              class="i-carbon:chevron-down absolute right-2 top-1/2 op50 -translate-y-1/2 pointer-events-none"
            />
          </div>
          <IconButton
            v-tooltip.bottom="'Reset sort'"
            v-if="!disableClearProjectSort"
            title="Reset sort"
            icon="i-carbon:reset"
            @click.passive="clearProjectSort(true)"
          />
        </div>
      </div>
      <div class="flex gap-1.5 flex-wrap items-center">
        <FilterStatus
          v-model="filter.failed"
          label="Fail"
          icon="i-carbon:close-outline"
          class="text-fail"
        />
        <FilterStatus
          v-model="filter.success"
          label="Pass"
          icon="i-carbon:checkmark-outline"
          class="text-pass"
        />
        <FilterStatus
          v-model="filter.skipped"
          label="Skip"
          icon="i-carbon:skip-forward"
          class="text-skip"
        />
        <FilterStatus
          v-model="filter.onlyTests"
          label="Only Tests"
          icon="i-carbon:chemistry"
          class="text-$accent"
        />
        <FilterStatus
          v-model="filter.slow"
          v-tooltip.bottom="`Slow tests${slowTime}`"
          label="Slow"
          icon="i-carbon:timer"
          class="text-warn"
        />
        <IconButton
          v-if="!disableFilter"
          v-tooltip.bottom="'Clear filter'"
          title="Clear filter"
          icon="i-carbon:filter-remove"
          @click.passive="clearFilter(false)"
        />
      </div>
    </div>
    <div class="flex-1 min-h-0 flex flex-col" data-testid="results-panel">
      <!-- empty-state -->
      <template
        v-if="(isFiltered || isFilteredByStatus || !!currentProjectName) && uiEntries.length === 0"
      >
        <div v-if="initialized" class="scrolls flex flex-col items-center p-4 gap-3 text-sm">
          <div class="i-carbon:search text-2xl text-muted" />
          <div v-if="searchMatcher.error" class="text-fail text-center">
            {{ searchMatcher.error }}
          </div>
          <div v-else class="text-muted">No matched test</div>
          <div class="flex flex-wrap justify-center gap-2">
            <button
              v-if="!disableClearSearch"
              type="button"
              class="text-xs border rounded border-base px-2 py-1 hover:bg-active"
              @click.passive="clearSearch(true)"
            >
              Clear Search
            </button>
            <button
              v-if="!disableFilter"
              type="button"
              class="text-xs border rounded border-base px-2 py-1 hover:bg-active"
              @click.passive="clearFilter(true)"
            >
              Clear Filter
            </button>
            <button
              type="button"
              class="text-xs border rounded border-base px-2 py-1 hover:bg-active"
              @click.passive="clearAll"
            >
              Clear All
            </button>
          </div>
        </div>
        <div v-else class="flex flex-col items-center px-4 py-4 font-light">
          <div class="i-carbon:circle-dash animate-spin" />
          <div class="op30">Loading...</div>
        </div>
      </template>
      <template v-else>
        <RecycleScroller
          class="scrolls flex-auto p-1"
          key-field="id"
          :item-size="28"
          :items="uiEntries"
          :buffer="disableVirtualization ? Infinity : 100"
          @scroll.passive="hideAllPoppers"
        >
          <template #default="{ item }">
            <ExplorerItem
              :task-id="item.id"
              :expandable="item.expandable"
              :type="item.type"
              :current="activeFileId === item.id"
              :indent="item.indent"
              :name="item.name"
              :typecheck="item.typecheck === true"
              :label="item.label"
              :project-name="item.projectName ?? ''"
              :state="item.state"
              :duration="item.duration"
              :slow="item.slow === true"
              :opened="item.expanded"
              :disable-task-location="!includeTaskLocation"
              :class="activeFileId && (selectedTest || activeFileId) === item.id ? 'selected' : ''"
              :on-item-click="onItemClick"
            />
          </template>
        </RecycleScroller>
      </template>
    </div>
    <div
      v-if="initialized"
      class="flex flex-wrap items-center gap-x-2 px-3 py-2 text-muted text-xs bg-header border-t border-base"
    >
      <span class="font-medium mr-auto">{{ filter.onlyTests ? 'Tests' : 'Files' }}</span>
      <div
        data-testid="explorer-summary"
        class="flex flex-wrap items-center gap-x-3 tabular-nums whitespace-nowrap"
      >
        <span :class="{ 'text-fail': testsTotal.failed }"> {{ testsTotal.failed }} failed </span>
        <span v-if="!isReport" :class="{ 'text-warn': testsTotal.running }">
          {{ testsTotal.running }} running
        </span>
        <span :class="{ 'text-pass': testsTotal.success }"> {{ testsTotal.success }} passed </span>
        <span :class="{ 'text-skip': testsTotal.skipped }"> {{ testsTotal.skipped }} skipped </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.controls {
  max-height: 55%;
}

.field {
  @apply border border-base rounded-md flex items-center gap-2 px-2 h-8 shrink-0 text-13px;
}

.field:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.field select {
  @apply appearance-none cursor-pointer outline-none bg-transparent absolute inset-0 w-full px-7 truncate;
}

.field option {
  color: var(--color-text);
  background: var(--background-color);
}
</style>
