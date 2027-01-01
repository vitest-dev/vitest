<script setup lang="ts">
import type { Params } from '~/composables/params'
import { computed, ref } from 'vue'
import DetailsHeaderButtons from '~/components/DetailsHeaderButtons.vue'
import {
  browserState,
  config,
  current,
  currentLogs,
  isReport,
  selectedTask,
} from '~/composables/client'
import { tagsDefinitions } from '~/composables/client/state'
import { hasFailedSnapshot } from '~/composables/explorer/collector'
import { viewMode } from '~/composables/params'
import { getBadgeNameColor, getProjectBadgeStyle } from '~/utils/task'
import { getNames } from '../../../vitest/src/utils/tasks.ts'
import FileDetailsModuleGraph from './FileDetailsModuleGraph.vue'
import IconButton from './IconButton.vue'
import StatusIcon from './StatusIcon.vue'
import TaskKindBadge from './TaskKindBadge.vue'
import ViewConsoleOutput from './views/ViewConsoleOutput.vue'
import ViewEditor from './views/ViewEditor.vue'
import ViewReport from './views/ViewReport.vue'
import ViewTestReport from './views/ViewTestReport.vue'

const emit = defineEmits<{
  (evt: 'toggleDetailsPanel'): void
}>()

const draft = ref(false)

const failedSnapshot = computed(() => {
  return selectedTask.value && hasFailedSnapshot(selectedTask.value)
})

const isTypecheck = computed(() => {
  return !!current.value?.meta?.typecheck
})

const label = computed(() => current.value?.meta?.__vitest_label__)

function open() {
  const filePath = current.value?.filepath
  if (filePath) {
    fetch(`/__open-in-editor?file=${encodeURIComponent(filePath)}`)
  }
}

function changeViewMode(view: Params['view']) {
  viewMode.value = view
}
const consoleCount = computed(() => {
  return currentLogs.value?.reduce((s, { size }) => s + size, 0) ?? 0
})

function onDraft(value: boolean) {
  draft.value = value
}

const projectName = computed(() => current.value?.file.projectName || '')
const projectBadgeStyle = computed(() => getProjectBadgeStyle(config.value, projectName.value))

const names = computed(() => (selectedTask.value ? getNames(selectedTask.value) : []))
const ancestors = computed(() => names.value.slice(0, -1).join(' › '))

const tags = computed(() => {
  const task = selectedTask.value
  if (!task || 'filepath' in task) {
    return []
  }
  return (task.tags || []).map((tag) => ({
    name: tag,
    description: tagsDefinitions.value[tag]?.description,
    color: getBadgeNameColor(tag),
  }))
})
</script>

<template>
  <div
    v-if="current && selectedTask"
    class="flex flex-col h-full max-h-full overflow-hidden"
    data-testid="file-detail"
  >
    <div>
      <div class="panel-header">
        <StatusIcon
          class="text-lg"
          :state="selectedTask.result?.state"
          :mode="selectedTask.mode"
          :failed-snapshot="failedSnapshot"
        />
        <TaskKindBadge :kind="'filepath' in selectedTask ? 'file' : selectedTask.type" />
        <div
          v-if="isTypecheck"
          v-tooltip.bottom="
            'This is a typecheck test. It won\'t report results of the runtime tests'
          "
          class="i-logos:typescript-icon flex-shrink-0"
        />
        <span v-if="label" class="badge text-cyan-700 dark:text-cyan-300">{{ label }}</span>
        <span
          v-if="current?.file.projectName"
          class="badge truncate max-w-30%"
          :title="current.file.projectName"
          :style="projectBadgeStyle"
        >
          {{ current.file.projectName }}
        </span>
        <div
          class="flex-1 min-w-0 overflow-hidden text-13px flex items-center"
          :title="names.join(' › ')"
        >
          <span
            v-if="ancestors"
            class="ancestors flex min-w-0 items-center gap-1 mr-1 text-muted font-mono text-xs"
          >
            <span class="truncate">{{ ancestors }}</span>
            <span class="i-carbon:chevron-right shrink-0" aria-hidden="true" />
          </span>
          <span
            class="truncate shrink-0 max-w-full"
            :class="{ 'font-mono': 'filepath' in selectedTask }"
          >
            {{ selectedTask.name }}
          </span>

          <span
            v-for="tag of tags"
            :key="tag.name"
            v-tooltip.bottom="tag.description"
            class="badge ml-2"
            :style="{ color: tag.color }"
            :title="tag.description"
          >
            {{ tag.name }}
          </span>
        </div>
        <div class="flex text-base">
          <IconButton
            v-if="!isReport"
            v-tooltip.bottom="'Open in editor'"
            title="Open in editor"
            icon="i-carbon-launch"
            :disabled="!current?.filepath"
            @click="open"
          />
          <DetailsHeaderButtons
            v-if="browserState"
            @toggle-details-panel="emit('toggleDetailsPanel')"
          />
        </div>
      </div>
      <div class="tabs flex flex-wrap items-center gap-1 px-2 py-1.5 border-base border-b">
        <button
          :aria-pressed="viewMode == null"
          data-testid="btn-report"
          @click="changeViewMode(null)"
        >
          <span class="text-base i-carbon:report" />
          Report
        </button>
        <button
          data-testid="btn-graph"
          :aria-pressed="viewMode === 'graph'"
          @click="changeViewMode('graph')"
        >
          <span class="text-base i-carbon:chart-relationship" />
          Module Graph
        </button>
        <button
          data-testid="btn-code"
          :aria-pressed="viewMode === 'editor'"
          @click="changeViewMode('editor')"
        >
          <span class="text-base i-carbon:code" />
          {{ draft ? '*&#160;' : '' }}Code
        </button>
        <button
          data-testid="btn-console"
          :aria-pressed="viewMode === 'console'"
          @click="changeViewMode('console')"
        >
          <span class="text-base i-carbon:terminal" />
          Console <span class="badge">{{ consoleCount }}</span>
        </button>
      </div>
    </div>

    <div class="flex flex-col flex-1 overflow-hidden">
      <FileDetailsModuleGraph
        v-if="viewMode === 'graph'"
        :key="`graph:${current.id}`"
        :file="current"
        :project-name="projectName"
      />
      <ViewEditor
        v-else-if="viewMode === 'editor'"
        :key="`editor:${current.id}`"
        :file="current"
        data-testid="editor"
        @draft="onDraft"
      />
      <ViewConsoleOutput v-else-if="viewMode === 'console'" :file="current" data-testid="console" />
      <template v-else-if="!viewMode">
        <ViewTestReport
          v-if="selectedTask.type === 'test'"
          :key="`test:${selectedTask.id}`"
          :test="selectedTask"
          data-testid="report"
        />
        <ViewReport
          v-else
          :key="`suite:${selectedTask.id}`"
          :suite="selectedTask"
          data-testid="report"
        />
      </template>
    </div>
  </div>
</template>

<style scoped>
.tabs,
.panel-header {
  container-type: inline-size;
}

.tabs button {
  @apply flex items-center gap-1.5 h-7 px-2.5 rounded-md text-13px text-muted hover:bg-active;
}

.tabs button[aria-pressed='true'] {
  color: var(--accent);
  background: var(--accent-soft);
}

@container (max-width: 430px) {
  .ancestors {
    display: none;
  }

  .tabs button {
    padding-inline: 6px;
    font-size: 12px;
  }

  .tabs button > :first-child {
    display: none;
  }
}
</style>
