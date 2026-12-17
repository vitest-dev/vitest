<script setup lang="ts">
import type { RunnerTask as Task, TaskState } from 'vitest'
import type { TaskTreeNodeType } from '~/composables/explorer/types'
import { Tooltip as VueTooltip } from 'floating-vue'
import { computed, nextTick } from 'vue'
import { client, config, isReport, runFiles, runTask } from '~/composables/client'
import { showTaskSource } from '~/composables/codemirror'
import { explorerTree } from '~/composables/explorer'
import { hasFailedSnapshot } from '~/composables/explorer/collector'
import { highlightRegex } from '~/composables/explorer/state'
import { coverageEnabled, disableCoverage } from '~/composables/navigation'
import { escapeHtml } from '~/utils/escape'
import { getProjectBadgeStyle } from '~/utils/task'
import IconAction from '../IconAction.vue'
import IconButton from '../IconButton.vue'
import StatusIcon from '../StatusIcon.vue'

// TODO: better handling of "opened" - it means to forcefully open the tree item and set in TasksList right now
const {
  taskId,
  indent,
  name,
  duration,
  slow,
  current,
  opened,
  expandable,
  typecheck,
  label,
  type,
  disableTaskLocation,
  onItemClick,
  projectName,
  state,
} = defineProps<{
  taskId: string
  name: string
  indent: number
  typecheck?: boolean
  label?: string
  duration?: number
  slow?: boolean
  state?: TaskState
  current: boolean
  type: TaskTreeNodeType
  opened: boolean
  expandable: boolean
  search?: string
  projectName?: string
  disableTaskLocation?: boolean
  onItemClick?: (task: Task) => void
}>()

const task = computed(() => client.state.idMap.get(taskId))

const failedSnapshot = computed(() => {
  // don't traverse the tree if it's a report
  if (isReport) {
    return false
  }

  const t = task.value
  return t && hasFailedSnapshot(t)
})

function toggleOpen() {
  if (!expandable) {
    return
  }

  if (opened) {
    explorerTree.collapseNode(taskId)
  } else {
    explorerTree.expandNode(taskId)
  }
}

async function onRun(task: Task) {
  onItemClick?.(task)
  if (coverageEnabled.value) {
    disableCoverage.value = true
    await nextTick()
  }

  if (type === 'file') {
    await runFiles([task.file])
  } else {
    await runTask(task)
  }
}

function updateSnapshot(task: Task) {
  return client.rpc.updateSnapshot(task.file)
}

const runButtonTitle = computed(() => {
  if (config.value.api?.allowExec === false) {
    return 'Cannot run tests when `api.allowExec` is `false`. Did you expose UI to the internet?'
  }
  return type === 'file'
    ? 'Run current file'
    : type === 'suite'
      ? 'Run all tests in this suite'
      : 'Run current test'
})

const highlighted = computed(() => {
  const regex = highlightRegex.value
  if (!regex) {
    return escapeHtml(name)
  }
  // the capture group puts every match at an odd index
  return name
    .split(regex)
    .map((part, i) =>
      i % 2 ? `<span class="highlight">${escapeHtml(part)}</span>` : escapeHtml(part),
    )
    .join('')
})

const disableShowDetails = computed(() => type !== 'file' && disableTaskLocation)
const showDetailsTooltip = computed(() => {
  return type === 'file'
    ? 'Open test details'
    : type === 'suite'
      ? 'View Suite Source Code'
      : 'View Test Source Code'
})
const showDetailsClasses = computed(() =>
  disableShowDetails.value ? 'color-red5 dark:color-#f43f5e' : null,
)

function showDetails() {
  const t = task.value!
  if (type === 'file') {
    onItemClick?.(t)
  } else {
    showTaskSource(t)
  }
}

const projectBadgeStyle = computed(() => getProjectBadgeStyle(config.value, projectName))
</script>

<template>
  <div
    v-if="task"
    class="item-wrapper flex items-center gap-1.5 px-2 w-full h-28px rounded hover:bg-active cursor-pointer"
    :aria-label="name"
    :data-current="current"
    data-testid="explorer-item"
    @click="onItemClick?.(task)"
  >
    <template v-if="indent > 0">
      <div v-for="i in indent" :key="i" class="h-full ml-1.5 w-1 shrink-0 border-l border-base" />
    </template>
    <div class="w-3.5 h-full shrink-0">
      <button
        v-if="type === 'file' || type === 'suite'"
        type="button"
        class="w-full h-full flex items-center"
        :aria-label="`${opened ? 'Collapse' : 'Expand'} ${name}`"
        :aria-expanded="opened"
        @click.stop="toggleOpen"
      >
        <div
          class="text-muted"
          :class="opened ? 'i-carbon:chevron-down' : 'i-carbon:chevron-right'"
        />
      </button>
    </div>
    <StatusIcon
      :state="state"
      :mode="task.mode"
      :failed-snapshot="failedSnapshot"
      :compact="type === 'test'"
    />
    <div class="flex flex-1 items-center gap-1.5 overflow-hidden">
      <div
        v-if="type === 'file' && typecheck"
        v-tooltip.bottom="'This is a typecheck test. It won\'t report results of the runtime tests'"
        class="i-logos:typescript-icon flex-shrink-0"
      />
      <span v-if="type === 'file' && label" class="badge text-cyan-700 dark:text-cyan-300">{{
        label
      }}</span>
      <span
        v-if="type === 'file' && projectName"
        class="badge max-w-40% shrink-0 truncate"
        :style="projectBadgeStyle"
        :title="projectName"
      >
        {{ projectName }}
      </span>
      <button
        type="button"
        class="truncate text-left text-13px"
        :aria-current="current ? 'true' : undefined"
        :aria-description="type"
        :class="{
          'text-fail': state === 'fail',
          'text-muted': state === 'skip' || task.mode === 'todo',
          'font-mono': type === 'file',
          'font-medium': type === 'suite',
        }"
        :title="name"
        v-html="highlighted"
      />
    </div>
    <span
      v-if="typeof duration === 'number'"
      class="duration text-11px font-mono whitespace-nowrap"
      :class="slow ? 'text-warn' : 'text-muted'"
    >
      {{ duration > 0 ? duration : '< 1' }}ms
    </span>
    <div class="test-actions gap-1 items-center">
      <IconAction
        v-if="!isReport && failedSnapshot && config.api?.allowExec && config.api?.allowWrite"
        v-tooltip.bottom="'Fix failed snapshot(s)'"
        data-testid="btn-fix-snapshot"
        title="Fix failed snapshot(s)"
        icon="i-carbon:result-old"
        @click.prevent.stop="updateSnapshot(task)"
      />
      <VueTooltip
        placement="bottom"
        class="w-1.4em h-1.4em op100 rounded flex"
        :class="showDetailsClasses"
      >
        <IconButton
          data-testid="btn-open-details"
          :title="showDetailsTooltip"
          :icon="type === 'file' ? 'i-carbon:document-view' : 'i-carbon:code-reference'"
          @click.prevent.stop="showDetails"
        />
        <template #popper>
          <div
            v-if="disableShowDetails"
            class="op100 gap-1 py-1 grid items-center grid-cols-[1.5em_1fr]"
          >
            <div class="i-carbon:information-square w-1.5em h-1.5em" />
            <div>
              {{ showDetailsTooltip }}: this feature is not available, you have disabled
              <span class="text-[#add467]">includeTaskLocation</span> in your configuration file.
            </div>
            <div style="grid-column: 2">
              Clicking this button the code tab will position the cursor at first line in the source
              code since the UI doesn't have the information available.
            </div>
          </div>
          <div v-else>
            {{ showDetailsTooltip }}
          </div>
        </template>
      </VueTooltip>
      <IconButton
        v-if="!isReport"
        v-tooltip.bottom="runButtonTitle"
        data-testid="btn-run-test"
        :title="runButtonTitle"
        icon="i-carbon:play-filled-alt"
        class="text-pass"
        :disabled="config.api?.allowExec === false"
        @click.prevent.stop="onRun(task)"
      />
    </div>
  </div>
</template>

<style scoped>
.item-wrapper[data-current='true'] {
  background-color: var(--accent-soft);
  box-shadow: inset 2px 0 var(--accent);
}

.test-actions,
.item-wrapper:is(:hover, :focus-within) .duration {
  display: none;
}
.item-wrapper:is(:hover, :focus-within) .test-actions {
  display: flex;
}
</style>
