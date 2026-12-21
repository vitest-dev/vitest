<script setup lang="ts">
import type { RunnerTestFile } from 'vitest'
import { nextTick } from 'vue'
import { browserState, client, config, isReport, runAll, runFiles } from '~/composables/client'
import { explorerTree } from '~/composables/explorer'
import { initialized, shouldShowExpandAll } from '~/composables/explorer/state'
import {
  clickOnTask,
  coverageEnabled,
  disableCoverage,
  showWorkspace,
  workspaceView,
} from '~/composables/navigation'
import Explorer from './explorer/Explorer.vue'
import IconButton from './IconButton.vue'

function updateSnapshot() {
  return client.rpc.updateSnapshot()
}

async function onRunAll(files?: RunnerTestFile[]) {
  if (config.value.api?.allowExec === false) {
    return
  }

  if (coverageEnabled.value) {
    disableCoverage.value = true
    await nextTick()
    if (workspaceView.value === 'coverage' && !browserState) {
      showWorkspace('dashboard')
      await nextTick()
    }
  }
  if (files?.length) {
    await runFiles(files)
  } else {
    await runAll()
  }
}

function collapseTests() {
  explorerTree.collapseAllNodes()
}

function expandTests() {
  explorerTree.expandAllNodes()
}

function getRerunTooltip(filteredFiles: RunnerTestFile[] | undefined) {
  if (config.value.api?.allowExec === false) {
    return 'Cannot run tests when `api.allowExec` is `false`. Did you expose UI to the internet?'
  }
  return filteredFiles
    ? filteredFiles.length === 0
      ? 'No test to run (clear filter)'
      : 'Rerun filtered'
    : 'Rerun all'
}
</script>

<template>
  <Explorer :on-item-click="clickOnTask" @run="onRunAll">
    <template #header="{ filteredFiles }">
      <span class="i-carbon:chemistry text-lg text-$accent shrink-0" />
      <span class="font-semibold flex-1 truncate">Tests</span>
      <div class="flex items-center gap-1 text-base">
        <IconButton
          v-show="!shouldShowExpandAll"
          v-tooltip.bottom="'Collapse tests'"
          title="Collapse tests"
          :disabled="!initialized"
          data-testid="collapse-all"
          icon="i-carbon:collapse-all"
          @click="collapseTests()"
        />
        <IconButton
          v-show="shouldShowExpandAll"
          v-tooltip.bottom="'Expand tests'"
          :disabled="!initialized"
          title="Expand tests"
          data-testid="expand-all"
          icon="i-carbon:expand-all"
          @click="expandTests()"
        />
        <IconButton
          v-if="
            explorerTree.summary.failedSnapshot &&
            !isReport &&
            config.api?.allowExec &&
            config.api?.allowWrite
          "
          v-tooltip.bottom="'Update all failed snapshot(s)'"
          title="Update all failed snapshot(s)"
          icon="i-carbon:result-old"
          :disabled="!explorerTree.summary.failedSnapshotEnabled"
          @click="explorerTree.summary.failedSnapshotEnabled && updateSnapshot()"
        />
        <button
          v-if="!isReport"
          v-tooltip.bottom="getRerunTooltip(filteredFiles)"
          type="button"
          class="run-button ml-1 flex items-center gap-1 py-1 px-2 rounded-md text-xs font-medium whitespace-nowrap disabled:op40 disabled:cursor-not-allowed"
          :aria-label="getRerunTooltip(filteredFiles)"
          :disabled="filteredFiles?.length === 0 || !config.api?.allowExec"
          data-testid="btn-run-all"
          @click="onRunAll(filteredFiles)"
        >
          <span class="i-carbon:play-filled-alt text-sm" />
          {{ filteredFiles ? 'Run filtered' : 'Run all' }}
        </button>
      </div>
    </template>
  </Explorer>
</template>

<style scoped>
.run-button {
  color: var(--accent);
  background-color: var(--accent-soft);
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
}

.run-button:enabled:hover {
  background-color: color-mix(in srgb, currentColor 18%, transparent);
}
</style>
